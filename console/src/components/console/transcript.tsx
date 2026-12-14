"use client";

import { activityTiming } from "@/lib/activity-timing";
import { ChatAttachmentUrlContext } from "@/components/console/public-page";
import { ChatTraceContext, traceMessageRows, traceRowsKey, CHAT_TRACE_MAX_ROWS } from "@/lib/chat-trace";
import { useChatDiagnostics } from "./chat-diagnostics";
import { observeChatTextPaint } from "@/lib/chat-text-paint";
import { DriveFileDownload, UploadedFileDownload } from "./uploaded-file-download";
import { TranscriptRows, TranscriptWindowProvider, WindowedScrollButton, useTranscriptWindow } from "./transcript-window";
import { DelayedChatSkeletonTurns } from "./chat-skeleton";

import {
  Conversation,
  ConversationContent,
  ConversationScrollButton
} from "@/components/ai-elements/conversation";
import {
  Message,
  MessageActions,
  MessageAction,
  MessageContent,
  MessageResponse
} from "@/components/ai-elements/message";
import { Activity, type ActivityProps } from "@/components/console/activity";
import { ImageGallery, ImageViewer } from "@/components/console/image-viewer";
import { SourceIcon } from "@/components/console/source-icon";
import { imageSourceUrls } from "@/lib/link-preview";
import { retireUploadImagePreview, uploadImagePreview } from "@/lib/chat-image-previews";
import { imageSizeKey, rememberImageSize, rememberedImageSize, reservedImageStyle } from "@/lib/image-sizes";
import { ScrollClamp } from "@/components/ui/scroll-clamp";
import { StatusDot } from "@/components/ui/status-dot";
import { TurnActivity, TurnActivityCurrent } from "@/components/console/turn-activity";
import { ThinkingVerb } from "@/components/console/thinking-verb";
import {
  assistantMarkdownComponents,
  UserText
} from "@/components/console/link-preview";
import { ConnectionCard, ConnectionCardFrame, CREDENTIAL_CONTROL, CredentialDialog, isConnectionPart } from "./connection-card";
import { CHAT_CARD_ROW, CHAT_CARD_SURFACE, CHAT_DIALOG_FIELD_LABEL, ChatCardAlert, ChatCardDescription, ChatCardDetails, ChatCardFooter, ChatCardHeader, ChatCardMeta } from "./chat-card";
import { AssistantReply, usePreloadOpenUi } from "./openui/assistant-reply";
import { chatColumn } from "./chat-column";
import { photoMosaicCell, photoMosaicGrid, photoMosaicGroups } from "./photo-mosaic";
import { CredentialSetupGuide, credentialFieldLabel, credentialFieldPlaceholder } from "./connection-setup-note";
import { PuffleMark } from "@/components/puffle-mark";
import { PuffleLoader, PuffleStill, type PuffleLoaderClock } from "@/components/puffle-loader";
import { AgentAvatar } from "./agent-avatar";
import type { TranscriptAnswer as InputResponse, TranscriptAuthorizationPart as EveAuthorizationPart, TranscriptToolPart as EveDynamicToolPart, TranscriptMessage as EveMessage, TranscriptPart as EveMessagePart } from "@/lib/transcript-message";
import { connectionServiceName, connectionWaitLabel, useParkedConnectionMessages } from "./parked-connection-parts";
import { connectionDisplayName } from "../../../../agent/lib/connection-display-name";
import { copyTranscriptIdentity, keepDrawnOrder, rowDeliveryId, transcriptMessageAgentAvatarPath, transcriptMessageKey, transcriptMessageSequence, transcriptMessageSessionId, type HistoricalLaterEnding, type TranscriptLoadingPhase } from "@/lib/historical-transcript";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleCheckIcon,
  CircleXIcon,
  CopyIcon,
  DownloadIcon,
  GlobeIcon,
  ShareIcon,
  FileArchiveIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  RefreshIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  XIcon
} from "@/components/ui/icons";
import { Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { ShareSiteDialog } from "./share-site-dialog";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { chatPlacementMemory, type FirstPlacement } from "@/lib/first-placements";
import { agentEditRows } from "@/lib/agent-edit-diff";
import {
  connectionKeyAttempt,
  listConnections,
  savePluginKey,
  savedKeyDetail,
  type AnswerRating,
  type ChatRun,
  type ConnectionScope,
  type AgentEditProposal,
  type MemoryProposal
} from "@/lib/console-api";
import {
  cancelTurn,
  continuedAfterInputRequest,
  messageDeliveryIds,
  messageMedia,
  messageSources,
  messageText,
  showPendingActivity,
  shownMedia,
  turnMedia,
  type ComposerAttachment,
  type SessionToken,
  type TurnMedia
} from "@/lib/eve-chat";
import { turnSourcesAllowed, turnSourcesVerdict } from "@/lib/turn-sources";
import { webSearchSourceHost, type WebSearchSource } from "../../../../agent/lib/web-search-sources";
import { formatAbsoluteMessageTimestamp, formatMessageTimestamp } from "@/lib/message-time";
import { replyExcerpt } from "@/lib/reply-excerpt";
import { boundedTranscriptPosition, readTranscriptPosition, writeTranscriptPosition } from "@/lib/transcript-position";
import { observeTranscriptScrollFrame, recordTranscriptMetric } from "@/lib/transcript-performance";
import { ActionButton } from "@/components/ui/action-button";
import type { NoticeAction } from "@/components/ui/notice";
import { IconButton } from "@/components/ui/icon-button";
import { CircleAlertIcon, StopIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Hint } from "@/components/ui/hint";
import { ApiError, alwaysAllowPending, answerApprovalCard, getOrganization, renewApprovalCard, type ApprovalIntent } from "@/lib/console-api";
import { APPROVAL_WORDING_UNKNOWN, type ApprovalCardHeading, approvalOutcomeWording, approvalTitle, approvalWording, type ApprovalDirectory, gitPushApprovalCard, gitPushApprovalWording, nativeApprovalTarget, nativeManagementApprovalCard, nativeManagementApprovalWording } from "../../../../agent/lib/approval-wording";
import { usePendingApproval } from "@/lib/pending-approval";
import { readConnectionKeyRequest, type ConnectionKeyRequest } from "../../../../agent/lib/connection-key-display";
import { readSecretRequest, type SecretRequest } from "../../../../agent/lib/secret-request-display";
import { SecretRequestCard, SecretSavedContext } from "./secret-request-card";
import { connectionDiscoveryStep, connectionProblemDisplay, connectionRecoveryDisplays } from "../../../../agent/lib/connection-card-display";
import { channelAssistantMessageText, channelMessageOrigin, channelMessageText, slackChatSenders } from "@/lib/channel-message";
import { useChatSenders } from "@/lib/chat-senders";
import { cn } from "@/lib/utils";
import { laterEndingNotice, STOPPED_NOTICE, turnOutcome, turnOutcomeNotice } from "@/lib/turn-outcome";
import { activityDetail, activityLabel, browserActivityStatus, isSubagentTool, workedLabel } from "@/lib/activity";
import { SubagentActivity } from "@/components/console/subagent-activity";
import { ToolCallDetailsContext } from "@/components/console/code-activity";
import { findSubagentCalls, isWorkingAgentReceipt, type SubagentCall } from "@/lib/subagent-activity";
import { authoritativeApprovalDeadline, type PendingApprovalDeadline } from "@/lib/approval-lifecycle";
import { describeInputResponse, inputRequestExpired, inputRequestSettled, inputRequestSkipped, inputRequestTurnDead, sanitizedInputRequest } from "@/lib/clarifying-questions";
import type { ChatAgentTask, ChatOrigin } from "@/lib/console-api";
import { ChatOriginBadge } from "./chat-origin-badge";
import { AgentCreationReceiptCard } from "./agent-creation-receipt";
import { agentCreationWatched, noteAgentCreationWatched } from "./agent-birth";
import { AutomationTriggerCard } from "./automation-trigger-card";
import { AGENT_BUBBLE, ROW_SPACING, useChatAppearance } from "./chat-appearance";
import { parseAutomationTriggerMessage } from "@/lib/automation-trigger-message";
import { readAgentCreationReceipt } from "../../../../agent/lib/agent-creation-receipt-display";
import { agentErrorMessage } from "@/lib/agent-error-message";
import { attachedImagesInMessage, userMessageWithoutAttachedImageMarkers } from "@/lib/chat-image-attachments";
import { parseAttachmentReferences, parseDriveFileReferences } from "../../../../agent/lib/file-upload-contract";
import { attachedFilesInMessage } from "@/lib/chat-file-attachments";
import { automationPrompt as readAutomationPrompt, automationResultRecord, automationResultText, automationRunInput, automationTriggerPhrase, slackMarkupToMarkdown, type AutomationPrompt } from "@/lib/automation-transcript";
import { dateLabel } from "./automation-runs/run-status";
import { agentAuthoringDisplayText } from "@/lib/agent-authoring-prompt";
import { ReadAloudAction } from "./read-aloud-action";

const EMPTY_AGENT_TASKS: readonly ChatAgentTask[] = [];
const EMPTY_LATER_ENDINGS: readonly HistoricalLaterEnding[] = [];

function taskTranscriptTurnId(task: ChatAgentTask, turnId: string, sessionId?: string): string {
  return sessionId !== undefined && task.originSessionId !== sessionId ? `${task.originSessionId}/${turnId}` : turnId;
}

export interface TranscriptProps {
  agentTasks?: readonly ChatAgentTask[];
  /** Failures recorded after a reply finished, drawn as a line under that reply. */
  laterEndings?: readonly HistoricalLaterEnding[];
  onTextPaint?: (turnId: string) => void;
  shouldMeasureTextPaint?: (turnId: string) => boolean;
  automationRunAt?: string;
  sessionId?: string;
  /** Stable identity across a draft receiving its first session id. */
  scrollKey?: string;
  /** Starts a replay preview at the newest message before its first paint. */
  initialAtBottom?: boolean;
  messages: readonly EveMessage[];
  /** The channel that supplied this conversation, when it was not the web. */
  origin?: ChatOrigin;
  /** Called after the server records names on the chat, so Recents can show them. */
  onChatIndexChanged?: () => void;
  running: boolean;
  /** Stream or durable chat-index sequence of the active turn, scoped to sessionId. */
  activeTurnSequence?: number;
  /**
   * How long each turn worked, in seconds, by turn id. A turn that is missing
   * says it worked without saying for how long.
   */
  seconds?: ReadonlyMap<string, number>;
  /** Milliseconds each turn has spent waiting on the person, by turn id. */
  waits?: ReadonlyMap<string, number>;
  /** When each turn's still-open wait on the person began, by turn id. */
  openWaits?: ReadonlyMap<string, number>;
  /** The person pressed Stop and the newest turn is ending. */
  stopping?: boolean;
  /** Durable message timestamps, by the ids Eve's reducer assigns. */
  messageTimestamps?: ReadonlyMap<string, string>;
  /**
   * The durable turn status for each turn, used to suppress authorization
   * controls once a turn has been cancelled or otherwise settled.
   */
  runs?: readonly ChatRun[];
  /**
   * Every question this chat's session parked is dead: the run or session that
   * could take its answer is over, so open asks read expired instead of live.
   */
  questionsDead?: boolean;
  /** The rating already on each answer, by message id. */
  ratings?: Record<string, AnswerRating>;
  /** Rates an answer, or withdraws the rating when the same thumb comes back. */
  onRate?: (messageId: string, rating: AnswerRating) => void;
  /** Adds selected answer text to the composer, optionally moving focus there. */
  onQuote?: (text: string, focus: boolean) => void;
  /** Answers a pending Eve approval in this same session. */
  onInputResponses?: (responses: readonly InputResponse[]) => void | Promise<void>;
  /** The durable deadline for each outstanding approval request. */
  approvalDeadlines?: ReadonlyMap<string, PendingApprovalDeadline>;
  /** Cancels the exact parked turn when its approval was not answered in time. */
  onApprovalExpired?: (turnId: string) => Promise<void>;
  /** Whether this viewer may submit a credential from this conversation. */
  canConnect?: boolean;
  /** Resolves a fresh Clerk session token for requests that leave this component. */
  getToken?: SessionToken;
  /** Where each sub-agent call's child stream lives, by the parent's tool call id. */
  subagentCalls?: ReadonlyMap<string, SubagentCall>;
  /** The automatic Postgres transcript read, shown without paging controls. */
  historyStatus?: "loading" | "failed";
  /** Eve is replaying the live tail after a reconnect. */
  catchingUp?: boolean;
  /** `target` names a saved reading line that older history should reach. */
  onLoadEarlierHistory?: (target?: EarlierHistoryTarget) => Promise<boolean>;
  historyLoading?: TranscriptLoadingPhase;
  /** A bounded replay begins partway through an unfinished streamed artifact. */
  partialResponse?: boolean;
  /** Retries a failed Postgres transcript read. */
  onRetryHistory?: () => void;
  /** The ways forward offered under the newest turn's failure reply, such as switching model. */
  failureActions?: (failure: string) => readonly NoticeAction[];
  /** Sends a failed user message and its attachments again from its transcript row. */
  onRetryMessage?: (message: { readonly id: string; readonly attachments: readonly ComposerAttachment[]; readonly text: string }) => void;
  /** Sends the person's "Saved ..." message after they answer a secret request card. */
  onSecretSaved?: (message: string) => void;
  /** Sends the person's next message when they connect an app an agent setup card asked for. */
  /** Optimistic sends whose transport failed without a delivery receipt. */
  unconfirmedMessageIds?: ReadonlySet<string>;
  /** Shared connector memory learned after completed turns, grouped into chat approvals. */
  memoryProposals?: readonly MemoryProposal[];
  /** The proposal group currently being approved or rejected. */
  memoryDecisionPending?: string | null;
  /** Changes an agent proposed from an `@` mention, waiting for the person. */
  agentEditProposals?: readonly AgentEditProposal[];
  agentEditPending?: string | null;
  onAgentEditDecision?: (proposalId: string, decision: "apply" | "dismiss" | "request_approval") => void | Promise<void>;
  /** Re-attaches the chat to follow a connect call the server woke after its card was finished. */
  onConnectionWaitFinished?: () => void;
  /** Applies or discards one connector memory package proposal. */
  onMemoryDecision?: (proposalGroupId: string, decision: "approve" | "reject") => void | Promise<void>;
}

const COPY_LABEL = {
  copied: "Copied",
  failed: "Could not copy"
} as const;

/**
 * What can be done to a message is not the message, so a row of actions stays
 * a shade lighter than muted until a button is pointed at, by pointer or by
 * keyboard: a ring around a faint icon says where focus is, not what the icon
 * is. The buttons take the resting colour by inheritance and the hover and
 * focus colours land on the icon inside them, because console.css resets
 * `button { color: inherit }` outside any layer, which beats a text colour
 * utility on the button itself. Pointing at a button brightens only its icon:
 * the ghost button's hover fill is dropped, so no tile appears behind it.
 */
const MESSAGE_ACTIONS_TONE = "text-muted-foreground/60 [&_button:focus-visible_svg]:text-foreground [&_button:hover_svg]:text-foreground [&_button:hover]:bg-transparent!";

/**
 * A message's action icons wait beside it until the pointer is over it, so a
 * long transcript is not striped with icons. They still keep their space, so
 * revealing them never moves the page, and they show for keyboard focus. A
 * screen that cannot hover always shows them, or touch would never reach them.
 */
const MESSAGE_ACTIONS_REVEAL = "transition-opacity [@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 focus-within:opacity-100";

/** Message action icons are drawn at the sidebar's icon size and stroke, so the two read as one set. */
const ACTION_ICON = { className: "size-[15px]" } as const;

const AUTHORIZATION_CANCEL_TIMEOUT_MS = 30_000;

/**
 * eve projects its session stream into the AI SDK `UIMessage` convention, so
 * every part renders through Vercel's AI Elements: markdown and code stream in
 * through Streamdown. Progress and tools share one work section that closes
 * when the turn settles, leaving the answer in the foreground. Raw reasoning
 * stays out of the UI; public automation progress notes remain inspectable
 * inside work details.
 * A reopened conversation settles on its newest message without replaying the
 * whole transcript as a scroll animation. While a turn is live, it follows the
 * newest token and stops following the moment you scroll up to read.
 */
/** A run's worked time when the stream did not carry its turn: stored history first, then its bare span. */
function runWorkedSeconds(run: ChatRun): number | undefined {
  if (run.seconds !== undefined) return run.seconds;
  return run.finishedAt && run.finishedAt !== run.startedAt
    ? Math.max(1, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1_000)) : undefined;
}

export function Transcript({ agentTasks = EMPTY_AGENT_TASKS, laterEndings = EMPTY_LATER_ENDINGS, sessionId, scrollKey, onTextPaint, shouldMeasureTextPaint, automationRunAt, initialAtBottom = false, messages: streamedMessages, origin, onChatIndexChanged, running, activeTurnSequence, seconds, waits, openWaits, stopping = false, messageTimestamps, runs, questionsDead = false, ratings, onRate, onQuote, onInputResponses, approvalDeadlines, onApprovalExpired, canConnect = false, getToken, subagentCalls, historyStatus, catchingUp = false, partialResponse = false, onRetryHistory, failureActions, onLoadEarlierHistory, historyLoading, onRetryMessage, onSecretSaved, unconfirmedMessageIds, memoryProposals = [], memoryDecisionPending = null, onMemoryDecision, agentEditProposals = [], agentEditPending = null, onAgentEditDecision, onConnectionWaitFinished }: TranscriptProps) {
  // A connect call parked on its card shows that card until the person finishes it.
  const { messages, waiting: connectionWaits } = useParkedConnectionMessages(streamedMessages, sessionId, running, onConnectionWaitFinished);
  // A chat paused on a connection card is waiting on the person, not thinking.
  const connectionWaitStatus = connectionWaitLabel(connectionWaits);
  useChatDiagnostics("Transcript", { messages: messages.length, running, historyStatus });
  useEffect(() => {
    if (!running) return;
    for (const message of messages) for (const part of message.parts) {
      if (part.type === "dynamic-tool" && (part.toolName === "agents" || part.toolName === "automation") && part.state !== "output-available" && part.state !== "output-error") {
        noteAgentCreationWatched(part.toolCallId);
      }
    }
  }, [messages, running]);
  usePreloadOpenUi();
  // An agent's own conversation is a thread with that agent; its page names it, so turns carry no mark.
  const agentChat = useChatAppearance() === "agent";
  const renderStartedAt = performance.now();
  // "A user message follows" is the same answer for every index once the last
  // user row is known, so the scan runs once per projection rather than once
  // per row.
  const lastUserIndex = useMemo(() => lastIndexOfRole(messages, "user"), [messages]);
  const toolCallDetails = useMemo(() => ({ sessionId, getToken }), [sessionId, getToken]);
  const latest = messages.at(-1);
  const activeRun = running ? [...(runs ?? [])].reverse().find(run => run.status === "running") : undefined;
  const activeMessage = activeRun ? messages.findLast((message, index) => index >= lastUserIndex && message.metadata?.turnId === activeRun.id) : latest;
  // Turn sequence remains authoritative before the prompt and between completed steps.
  const sequenceKey = sessionId !== undefined && activeTurnSequence !== undefined
    ? `turn:${JSON.stringify([sessionId, activeTurnSequence])}`
    : undefined;
  const settledRunIds = useMemo(() => new Set(
    (runs ?? []).filter(run => run.status !== "running").map(run => run.id)
  ), [runs]);
  // A new send can briefly replace the replay with an older prefix. Once this
  // mounted chat observed a terminal turn, that prefix cannot restart its UI.
  const settledTurns = useMemo(() => new Map<string, { status: ChatRun["status"]; seconds?: number }>(), [sessionId, scrollKey]);
  useLayoutEffect(() => {
    const byId = new Map((runs ?? []).map(run => [run.id, run]));
    for (const message of messages) {
      const run = byId.get(message.metadata?.turnId ?? "");
      if (run === undefined || run.status === "running") continue;
      const duration = seconds?.get(run.id) ?? runWorkedSeconds(run);
      settledTurns.set(activityTurnKey(message), { status: run.status, seconds: duration });
    }
  }, [messages, runs, seconds, settledTurns]);
  // A stale sequence or pending hint can name a turn that already settled. A
  // settled turn keeps its answer in the foreground, so its key must never mark
  // the turn active; fall through to the next live candidate.
  const settledKey = (key: string | undefined) => key !== undefined && (settledTurns.has(key) || messages.some(message =>
    activityTurnKey(message) === key
    && message.metadata?.turnId !== undefined
    && settledRunIds.has(message.metadata.turnId)));
  const activeKey = [
    running && sequenceKey !== undefined ? sequenceKey : undefined,
    running && activeMessage ? activityTurnKey(activeMessage) : undefined,
    activeRun ? `turn:${activeRun.id}` : undefined
  ].find(key => key !== undefined && !settledKey(key));
  // The turn Stop was pressed on, remembered across the renders where nothing reads as running.
  const lastActiveKey = useRef<string | undefined>(undefined);
  if (running && activeKey !== undefined) lastActiveKey.current = activeKey;
  const stoppingKey = stopping ? lastActiveKey.current : undefined;
  const automationPrompts = useMemo(() => new Map(messages.flatMap(message => {
    const prompt = message.role === "user" ? readAutomationPrompt(messageText(message)) : undefined;
    return prompt ? [[activityTurnKey(message), { ...prompt, instructions: automationRunInput(messageText(message)) }] as const] : [];
  })), [messages]);
  /**
   * Whether an open question this message carries can still be answered: a
   * message from a session the chat already moved past belongs to a dead
   * session, the workspace marks the whole chat's asks dead when its run or
   * session is over, and a turn that failed or was stopped buried its own.
   */
  const questionOwnerGone = useCallback((message: EveMessage): boolean => {
    const stamped = transcriptMessageSessionId(message);
    if (stamped !== undefined && stamped !== sessionId) return true;
    if (questionsDead) return true;
    return inputRequestTurnDead(runs?.find((run) => run.id === message.metadata?.turnId)?.status);
  }, [questionsDead, runs, sessionId]);
  const approvalTurnId = (message: EveMessage): string | undefined => {
    const owner = transcriptMessageSessionId(message);
    return owner !== undefined && owner !== sessionId ? undefined : message.metadata?.turnId;
  };
  const { normalizedMessages, automationWorkNotes } = useMemo(() => {
    const automationWorkNotes = new WeakSet<EveMessagePart>();
    const userTurns = new Set(messages.filter(message => message.role === "user").map(message => message.metadata?.turnId));
    const taskReplies = new Set(agentTasks.filter(task => task.result && userTurns.has(taskTranscriptTurnId(task, task.requestTurnId, sessionId)))
      .map(task => taskTranscriptTurnId(task, `agent-reply:automation-definition:${task.runId}:chat`, sessionId)));
    const visible = messages.filter((message, index) => !taskReplies.has(message.metadata?.turnId ?? "")
      && (drawn(message, index < lastUserIndex, questionOwnerGone(message)) || inputResponseMessages(message).length > 0));
    const results = automationResultParts(visible, automationPrompts);
    const normalizedMessages = visible.map(message => {
      const prompt = automationPrompts.get(activityTurnKey(message));
      if (prompt === undefined) {
        if (message.role !== "assistant"
          || !/^(?:[^/]+\/)?agent-reply:automation-definition:/u.test(message.metadata?.turnId ?? "")) return message;
        let rewritten = false;
        const parts = message.parts.map(part => {
          if (part.type !== "text") return part;
          const text = automationResultText(part.text);
          if (text === undefined) return part;
          rewritten = true;
          return { ...part, text };
        });
        return rewritten ? copyTranscriptIdentity(message, { ...message, parts }) : message;
      }
      if (message.role === "user") {
        return copyTranscriptIdentity(message, { ...message, parts: message.parts.map(part => part.type !== "text" ? part : { ...part, text: automationRunText(prompt) }) });
      }
      // An automation turn answers once, with its result. The progress notes
      // it wrote between tool calls are part of the work, so they move into
      // the turn's work details instead of reading as the answer.
      const result = results.get(activityTurnKey(message));
      return copyTranscriptIdentity(message, { ...message, parts: message.parts.map((part, index): EveMessage["parts"][number] => {
        if (part.type !== "text" || !part.text.trim()) return part;
        const text = automationResultText(part.text) ?? part.text;
        if (result !== undefined && result.messageId === message.id && result.partIndex === index) {
          return { ...part, text: slackMarkupToMarkdown(text) };
        }
        const note: EveMessagePart = { type: "reasoning", text, state: "done" };
        // Only public text moved by this projection is a work note. Incoming
        // reasoning or model-supplied metadata cannot create this identity.
        automationWorkNotes.add(note);
        return note;
      }) });
    });
    return { normalizedMessages, automationWorkNotes };
  }, [agentTasks, messages, lastUserIndex, automationPrompts, questionOwnerGone, sessionId]);
  const laterEndingsByTurn = useMemo(() => {
    const grouped = new Map<string, HistoricalLaterEnding[]>();
    for (const ending of laterEndings) grouped.set(ending.turnId, [...(grouped.get(ending.turnId) ?? []), ending]);
    return grouped;
  }, [laterEndings]);
  const tasksByTurn = useMemo(() => {
    const grouped = new Map<string, ChatAgentTask[]>();
    for (const task of agentTasks) {
      const turnId = taskTranscriptTurnId(task, task.requestTurnId, sessionId);
      grouped.set(turnId, [...(grouped.get(turnId) ?? []), task]);
    }
    return grouped;
  }, [agentTasks, sessionId]);
  const placements = useMemo(() => chatPlacementMemory(sessionId ?? scrollKey ?? "chat"), [scrollKey, sessionId]);
  // Pending, live and saved copies pass through the same display lifecycle.
  const drawnMessages = useMemo(() => {
    const ordered = keepDrawnOrder(normalizedMessages, placements.drawn);
    return withTrailingSteersAfterAnswers(ordered, steerPlacements(ordered, transcriptRowKeys(ordered), placements));
  }, [normalizedMessages, placements]);
  const trace = useContext(ChatTraceContext);
  const renderTraceKey = useRef("");
  useLayoutEffect(() => {
    if (!trace) return;
    const rows = traceMessageRows(drawnMessages);
    const key = JSON.stringify([traceRowsKey(rows), running, historyStatus]);
    if (renderTraceKey.current === key) return;
    renderTraceKey.current = key;
    trace.record("render", { after: rows, running, message_count: drawnMessages.length, truncated: drawnMessages.length > CHAT_TRACE_MAX_ROWS, rows_omitted: Math.max(0, drawnMessages.length - CHAT_TRACE_MAX_ROWS) });
  }, [drawnMessages, running, historyStatus, trace]);
  const lastDrawnUserIndex = useMemo(() => lastIndexOfRole(drawnMessages, "user"), [drawnMessages]);
  // A failed send does not answer a reply, so its form stays open for a retry.
  const lastSentUserIndex = useMemo(
    () => drawnMessages.findLastIndex((message) => message.role === "user" && message.metadata?.status !== "failed"),
    [drawnMessages]
  );
  // A chat with a single answer has nothing to stripe, so that answer keeps its
  // actions in view instead of waiting for the pointer.
  const onlyAnswer = useMemo(
    () => drawnMessages.filter(message => message.role === "assistant" && messageText(message).length > 0).length === 1,
    [drawnMessages]
  );
  const setupRequirementsByMessage = useMemo(
    () => automationSetupRequirementsByMessage(drawnMessages),
    [drawnMessages]
  );
  const automationSetupActionIds = useMemo(
    () => new Set([...setupRequirementsByMessage.values()].flatMap(requirements =>
      requirements.map(requirement => requirement.part.toolCallId)
    )),
    [setupRequirementsByMessage]
  );
  // A recovered prompt can appear before saved history and must not hide its loading status.
  // A saved chat reconnecting before its first read has not started loading yet, but it is
  // already a conversation on its way, unlike a new chat, which has no session.
  const showHistoryStatus = historyStatus === "loading"
    || historyStatus === undefined && catchingUp && sessionId !== undefined && messages.length === 0;
  // Once the history skeleton is on screen, the window's own loader takes over without
  // its fade-in delay, so arriving history never shows a blank frame between them.
  const [skeletonShownFor, setSkeletonShownFor] = useState<string | undefined>(undefined);
  // A turn draws nothing at all between its parts: before the first delta, and
  // again after a trace or a call while the answer is still being decided.
  // The shimmer covers those gaps, and steps aside whenever a part is already
  // saying that Puffle is working. A new send can publish its running state one
  // render before its optimistic question, so the shimmer also waits for the
  // first drawable row instead of appearing alone.
  const activityTurns = useMemo(() => {
    const turns = collectTurnActivity(drawnMessages, automationWorkNotes);
    for (const message of drawnMessages) {
      const key = activityTurnKey(message);
      if (!automationPrompts.has(key)) continue;
      const turn = turns.get(key);
      if (turn === undefined) turns.set(key, { owner: activityMessageKey(message), parts: [] });
      else if (message.role === "assistant" && answers(message)) turn.owner = activityMessageKey(message);
    }
    return turns;
  }, [drawnMessages, automationPrompts, automationWorkNotes]);
  const recentBackgroundTurnKey = useMemo(() => {
    let key: string | undefined;
    for (const [turnKey, turn] of activityTurns) {
      if (turn.parts.some(({ part }) => isBackgroundAgentPart(part))) key = turnKey;
    }
    return key;
  }, [activityTurns]);
  const recentBackgroundCallIds = recentBackgroundTurnKey === undefined
    ? []
    : (activityTurns.get(recentBackgroundTurnKey)?.parts ?? [])
      .map(({ part }) => part)
      .filter(isBackgroundAgentPart)
      .map(part => part.toolCallId)
      .filter(callId => !subagentCalls?.has(callId));
  const backgroundLookupKey = JSON.stringify([sessionId, recentBackgroundTurnKey, recentBackgroundCallIds]);
  const [backgroundLookup, setBackgroundLookup] = useState<{
    key: string;
    calls: ReadonlyMap<string, SubagentCall>;
  } | null>(null);
  const [backgroundLookupRetry, setBackgroundLookupRetry] = useState(0);
  const backgroundLookupAttempt = `${backgroundLookupKey}:${backgroundLookupRetry}`;
  const [slowBackgroundLookup, setSlowBackgroundLookup] = useState<string | null>(null);
  useEffect(() => {
    if (sessionId === undefined || getToken === undefined || recentBackgroundCallIds.length === 0) return;
    const controller = new AbortController();
    setBackgroundLookup(null);
    setSlowBackgroundLookup(null);
    const slowTimer = setTimeout(() => setSlowBackgroundLookup(backgroundLookupAttempt), 10_000);
    void findSubagentCalls({ sessionId, callIds: recentBackgroundCallIds, token: getToken, signal: controller.signal })
      .then(calls => {
        if (!controller.signal.aborted) {
          clearTimeout(slowTimer);
          setBackgroundLookup({ key: backgroundLookupKey, calls });
          setSlowBackgroundLookup(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          clearTimeout(slowTimer);
          setBackgroundLookup({ key: backgroundLookupKey, calls: new Map() });
          setSlowBackgroundLookup(null);
        }
      });
    return () => { clearTimeout(slowTimer); controller.abort(); };
    // The key includes the session, turn, and call IDs without depending on a new array each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backgroundLookupKey, backgroundLookupRetry, getToken]);
  const retryBackgroundLookup = useCallback(() => setBackgroundLookupRetry(count => count + 1), []);
  const pending = showPendingActivity(running, drawnMessages.length) && !activityTurns.has(activeKey ?? "") && !occupied(latest);
  // Puffle's mark moves only while it works; waiting on the person is not work.
  const lastTurnId = drawnMessages.at(-1)?.metadata?.turnId;
  // From the press of Stop, the newest turn already reads as stopped, as Devin's does.
  const stoppedLast = stopping || (lastTurnId !== undefined && runs?.find(run => run.id === lastTurnId)?.status === "stopped");
  const working = (running || pending) && connectionWaitStatus === undefined && !stoppedLast;
  // One loader clock per stretch of work, shared by the pending row and the turn's mark.
  const [loader, setLoader] = useState<{ sessionId?: string; key?: string; clock: PuffleLoaderClock } | null>(null);
  useEffect(() => {
    setLoader(current => {
      const same = current !== null && current.sessionId === sessionId ? current : null;
      const live = working
        ? same !== null && same.clock.doneAt === undefined ? same : { sessionId, clock: { startedAt: performance.now() } }
        : same === null || same.clock.doneAt !== undefined ? same : { ...same, clock: { ...same.clock, doneAt: performance.now() } };
      return live === null || activeKey === undefined || live.key === activeKey ? live : { ...live, key: activeKey };
    });
  }, [working, activeKey, sessionId]);
  const settleLoader = useCallback(() => setLoader(current => current?.clock.doneAt === undefined ? current : null), []);
  const rowKeys = useMemo(() => transcriptRowKeys(drawnMessages), [drawnMessages]);
  const steers = useMemo(() => steerPlacements(drawnMessages, rowKeys, placements), [drawnMessages, placements, rowKeys]);
  // A reopened running chat has history, and its running turn's answer is
  // still streaming in from Eve. Its first paint waits for that answer, but
  // only while it has nothing to draw: steps it is working on are the answer
  // so far, and waiting on its text would hold them back for no new content.
  // A message still on its way says nothing about the answer, so look past it.
  const lastDrawn = drawnMessages.findLast(message => message.metadata?.optimistic !== true);
  const answerPending = running && drawnMessages.length > 2 && lastDrawn !== undefined
    && (lastDrawn.role === "user" || lastDrawn.role === "assistant" && lastDrawn.parts.every(part =>
      part.type === "step-start" || part.type === "text" && part.text.trim() === ""));
  // A steer is part of its turn's answer, not a turn of its own to jump to,
  // unless Eve made it the next turn.
  const turns = useMemo(
    () => drawnMessages.filter((message, index) => message.role === "user" && !steers.rows.has(index) && !steers.trailing.has(index)),
    [drawnMessages, steers]
  );
  const turnReplies = useMemo(() => turnReplyTexts(drawnMessages), [drawnMessages]);
  // The person, not the tools, decides whether a turn's sources belong under
  // its answer: the classifier reads each distinct question once, so a turn spent doing
  // something never wears the links its incidental searches produced.
  const turnUserText = useMemo(() => {
    const texts = new Map<string, string>();
    let latestUser = "";
    for (const message of drawnMessages) {
      if (message.role === "user") latestUser = origin === undefined ? messageText(message) : channelMessageText(messageText(message), origin);
      const key = activityTurnKey(message);
      if (!texts.has(key)) texts.set(key, latestUser);
    }
    return texts;
  }, [drawnMessages, origin]);
  // Every Slack sender in the chat, so a message is credited to its own writer.
  const chatSenders = useMemo(
    () => origin?.channel === "slack"
      ? slackChatSenders(drawnMessages.flatMap(message => message.role === "user" ? [messageText(message)] : []))
      : { ids: new Set<string>() },
    [drawnMessages, origin?.channel]
  );
  const senderLookup = useChatSenders(sessionId, origin, chatSenders, onChatIndexChanged);
  const openWork = useRef<Record<string, { open: boolean; running: boolean }>>({});
  const [selection, setSelection] = useState<AnswerSelection | null>(null);

  useEffect(() => {
    const dismiss = () => setSelection(null);
    const updateSelection = () => {
      const container = selectedAnswerContainer();
      setSelection(container === null ? null : readAnswerSelection(container));
    };
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    document.addEventListener("selectionchange", updateSelection);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("selectionchange", updateSelection);
    };
  }, []);

  const captureSelection = useCallback((container: HTMLElement) => {
    requestAnimationFrame(() => setSelection(readAnswerSelection(container)));
  }, []);

  const quoteSelection = useCallback(() => {
    if (selection === null) return;
    onQuote?.(selection.text, false);
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  }, [onQuote, selection]);

  const initialScroll = useMemo(() => {
    if (running || sessionId === undefined) return "instant";
    const entry = readTranscriptPosition(sessionId);
    return entry === null || entry.isAtBottom ? "instant" : false;
  }, [running, sessionId]);

  const markedTurns = new Set<string>();
  const lastSteerByAnswer = new Map([...steers.byAnswer].map(([answer, rows]) => [answer, rows.at(-1)!.messageIndex]));
  for (const [steer, answer] of steers.trailing) lastSteerByAnswer.set(answer, steer);
  const liveSteer = running && activityTurns.has(activeKey ?? "")
    ? [...lastSteerByAnswer].findLast(([answer]) => activityTurnKey(drawnMessages[answer]!) === activeKey)?.[1]
    : undefined;
  const liveActivityParts = activityTurns.get(activeKey ?? "")?.parts.map(entry => entry.part) ?? [];
  const positionKey = sessionId ?? scrollKey;
  const managedRows = positionKey !== undefined;
  const windowed = managedRows && drawnMessages.length > 120;
  // The bubble drawn next to each row: steers are drawn inside their answer,
  // so a row skips them. A steer is followed by the next steer when only
  // folded work sits between them, and by the row after its answer when
  // nothing of a running answer is drawn after it.
  const steerOrder = new Map([...steers.byAnswer].map(([answer, rows]) =>
    [answer, [...rows].sort((left, right) => left.partIndex - right.partIndex)]));
  const answerOfSteer = new Map([...steerOrder].flatMap(([answer, rows]) => rows.map(steer => [steer.messageIndex, answer] as const)));
  const drawnBetween = (answer: number, from: number, to?: number) => drawnMessages[answer]!.parts.slice(from, to).some(part =>
    part.type === "text" ? part.text.trim().length > 0 : part.type === "dynamic-tool" && part.toolMetadata?.eve?.inputRequest !== undefined);
  const steerEndsAnswer = (index: number) => {
    const answer = answerOfSteer.get(index);
    const last = answer === undefined ? undefined : steerOrder.get(answer)!.at(-1)!;
    // The answer's images, recordings and files are drawn under its steers, wherever their step was.
    return answer !== undefined && last!.messageIndex === index && running
      && activityTurnKey(drawnMessages[answer]!) === activeKey && !drawnBetween(answer, last!.partIndex)
      && shownMedia(messageMedia(drawnMessages[answer]!)).length === 0;
  };
  const nextDrawn = (index: number) => {
    const answer = answerOfSteer.get(index);
    if (answer !== undefined) {
      const rows = steerOrder.get(answer)!;
      const at = rows.findIndex(steer => steer.messageIndex === index);
      const following = rows[at + 1];
      if (following !== undefined) {
        return drawnBetween(answer, rows[at]!.partIndex, following.partIndex) ? undefined : drawnMessages[following.messageIndex];
      }
      if (!steerEndsAnswer(index)) return undefined;
      index = answer;
    }
    let next = index + 1;
    while (steers.rows.has(next)) next += 1;
    return drawnMessages[next];
  };
  // Replies that share one row of actions, so copy and read aloud cover all of them.
  const groupedReplies = (index: number) => {
    let current = drawnMessages[index]!;
    const replies = [current];
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      if (nextDrawn(previous) !== current) {
        if (steers.rows.has(previous)) continue;
        break;
      }
      const reply = drawnMessages[previous]!;
      if (reply.role !== "assistant" || messageText(reply).length === 0
        || reply.metadata?.turnId === undefined || current.metadata?.turnId === undefined) break;
      replies.unshift(reply);
      current = reply;
    }
    return replies;
  };
  // Like Devin, a stopped turn draws no line of its own: the status line under the chat says how to go on.
  const compactAfterKeys = new Set(drawnMessages.flatMap((message, index) =>
    message.role === "user" && nextDrawn(index)?.role === "user"
      && [null, agentChat ? null : STOPPED_NOTICE].includes(turnOutcomeNotice(drawnMessages, index, runs))
      ? [transcriptMessageKey(message)] : []));
  // An answer whose last drawn bubble is a grouped steer keeps its row tight too.
  const compactRowKeys = new Set([...compactAfterKeys, ...[...steerOrder].flatMap(([answer, rows]) =>
    compactAfterKeys.has(transcriptMessageKey(drawnMessages[rows.at(-1)!.messageIndex]!)) && steerEndsAnswer(rows.at(-1)!.messageIndex)
      ? [transcriptMessageKey(drawnMessages[answer]!)] : [])]);
  const automationAnchor = automationRunAt === undefined ? undefined : drawnMessages.findLast(message =>
    message.role === "user" && automationPrompts.get(activityTurnKey(message))?.occurredAt === automationRunAt);
  const statusLine = !agentChat && (working || connectionWaitStatus !== undefined || drawnMessages.length > 0) ? (
    // Like Devin, one status line always closes the chat: Puffle's moving mark and
    // what it is doing while it works, and a still orange mark once it waits on the person.
    <div className="mt-5 mb-2 flex select-none items-start gap-[6px] text-[13px] leading-[18px] text-[rgb(25_25_25/0.56)] dark:text-foreground/[0.56]"
      data-puffle-status="" data-puffle-working={working && connectionWaitStatus === undefined ? "" : undefined}
      data-connection-wait={connectionWaitStatus === undefined ? undefined : ""}>
      {working && connectionWaitStatus === undefined
        ? <TurnMark loader={loader?.clock} onSettled={settleLoader} />
        : <span className="flex size-[17px] shrink-0 items-center justify-center"><PuffleStill tone="waiting" className="size-3" /></span>}
      <p className="min-w-0" role={working || connectionWaitStatus !== undefined ? "status" : undefined}>
        {connectionWaitStatus ?? (working ? liveStepLabel(liveActivityParts, sessionId) ?? <ThinkingVerb /> : (stoppedLast ? "Send a message to resume" : "Puffle is awaiting instructions"))}
      </p>
    </div>
  ) : null;
  // Inside the newest row, the status line moves with the text streaming above it instead of
  // sitting where the row's last measured height left it. Approval cards drawn after the rows keep it below them.
  const statusInLastRow = memoryProposals.length === 0 && agentEditProposals.length === 0;
  const lastRowIndex = drawnMessages.findLastIndex((_, index) => !steers.rows.has(index));
  return (
    <SecretSavedContext.Provider value={onSecretSaved}>
    <ToolCallDetailsContext.Provider value={toolCallDetails}>
    <TranscriptWindowProvider key={scrollKey ?? sessionId}>
    <Conversation className="min-h-0" initial={initialScroll} resize="instant">
      {showHistoryStatus && <p className="sr-only" role="status">Loading conversation...</p>}
      {/* Bottom fade into the composer. */}
      <ConversationContent className={cn(chatColumn, ROW_SPACING[agentChat ? "agent" : "chat"].gap, "py-6")} data-transcript-content="" scrollClassName="scroll-fade-bottom" onClickCapture={event => {
        const target = event.target instanceof Element ? event.target.closest("button") : null;
        const action = target?.getAttribute("aria-label") ?? target?.textContent?.trim();
        const milestone = action === "Approve" || action === "Always run this tool" ? "approve" : action === "Not now" ? "reject"
          : action === "Connect" || action === "Continue sign-in" ? "connect" : action === "Continue" ? "continue" : undefined;
        if (milestone) trace?.record("card", { reason: "update", milestone });
      }}>
        <EarlierHistory
          maintainPosition={!managedRows}
          firstMessageKey={drawnMessages[0] === undefined ? undefined : transcriptMessageKey(drawnMessages[0])}
          loading={historyLoading}
          onLoad={historyStatus === "failed" ? undefined : onLoadEarlierHistory}
          failureMessage={historyStatus !== "failed" ? undefined : drawnMessages.length === 0
            ? "We couldn’t load this conversation."
            : "Some earlier messages could not be loaded."}
          onRetry={onRetryHistory}
        />
        {partialResponse && (
          <p role="status" className="text-center text-caption text-muted-foreground">
            Showing the latest part of this response. Earlier text will appear when available.
          </p>
        )}
        {showHistoryStatus && drawnMessages.length === 0 && <DelayedChatSkeletonTurns className="flex flex-col gap-6" onShown={() => setSkeletonShownFor(sessionId)} />}
        <TranscriptRows enabled={windowed} sessionId={positionKey} running={running} catchingUp={catchingUp || answerPending} historyFailed={historyStatus === "failed"}
          skeletonOnScreen={sessionId !== undefined && skeletonShownFor === sessionId}
          compactAfterKeys={compactRowKeys}
          messageKeys={drawnMessages.map(transcriptMessageKey)} rowKeys={rowKeys} turnKeys={turns.map(transcriptMessageKey)}
          pinnedKeys={drawnMessages.filter(message => message.parts.some(part => part.type === "dynamic-tool" && pendingInputRequest(part))).map(transcriptMessageKey)}>
        {drawnMessages.map(function renderRow(message: EveMessage, messageIndex: number, inline?: unknown): ReactNode {
          // A steer keeps an empty row so row positions stay aligned; its
          // bubble is drawn inside its turn's answer.
          if (inline !== true && steers.rows.has(messageIndex)) return <Fragment key={rowKeys[messageIndex]} />;
          const rowKey = rowKeys[messageIndex]!;
          const agentAvatarPath = transcriptMessageAgentAvatarPath(message);
          // Puffle's mark, once per turn on its first row, ahead of what it says.
          const claimTurnMark = () => {
            const key = activityTurnKey(message);
            if (agentChat || agentAvatarPath === undefined || message.role !== "assistant" || markedTurns.has(key)) return false;
            markedTurns.add(key);
            return true;
          };
          const automationPrompt = automationPrompts.get(activityTurnKey(message));
          const automatedUser = message.role === "user" && automationPrompt !== undefined;
          const answering = running && message.role === "assistant" && activeKey === activityTurnKey(message);
          const turnLoader = loader !== null && loader.key === activityTurnKey(message) ? loader.clock : undefined;
          const messageOrigin = message.role !== "user" || origin === undefined || origin.channel === "web"
            ? undefined
            : channelMessageText(messageText(message), origin) === messageText(message)
              ? undefined
              : channelMessageOrigin(messageText(message), senderLookup.origin ?? origin, senderLookup.senders);
          // What the person's bubble says, as they would copy it from the screen.
          const userCopyText = message.role !== "user" ? "" : message.parts
            .flatMap((part) => {
              if (part.type !== "text") return [];
              const text = channelMessageText(part.text, messageOrigin);
              return parseAutomationTriggerMessage(text) === null ? [userVisibleText(text)] : [];
            })
            .join("\n")
            .trim();
          // The activity is what to look at while the turn is deciding; once it
          // has answered, the answer is, and the steps it took to get there are
          // scaffolding standing in front of it.
          const answered = !answering && answers(message);
          const sentPast = messageIndex < lastDrawnUserIndex;
          const replyAnswered = messageIndex < lastSentUserIndex;
          const turnActivity = activityTurns.get(activityTurnKey(message));
          const traceOwner = turnActivity?.owner === activityMessageKey(message);
          const ownsActivity = traceOwner;
          const instructions = ownsActivity && automationPrompt ? [automationPrompt.instructions, ...messages.flatMap(candidate =>
            candidate.role === "assistant" && activityTurnKey(candidate) === activityTurnKey(message)
              ? candidate.parts.flatMap(part => {
                const record = part.type === "text" ? automationResultRecord(part.text) : undefined;
                return record === undefined ? [] : [record];
              })
              : [])].join("\n\n") : undefined;
          const activityEntries = turnActivity?.parts ?? [];
          const activityParts = activityEntries.map(entry => entry.part);
          // Tool-only fragments share one activity owner. Keep their delivered
          // media and sources with that owner too, outside the collapsed trace.
          const displayMessage = traceOwner ? { ...message, parts: activityParts } : message;
          const shown = message.role === "user" ? [] : turnActivity && !traceOwner ? [] : shownMedia(messageMedia(displayMessage));
          const sources = turnActivity && !traceOwner ? [] : messageSources(displayMessage);
          // The reply names where a found picture came from, so its links are
          // what the open picture credits.
          const replyText = shown.some((item) => item.kind === "image")
            ? messages.filter(candidate => candidate.role === "assistant" && activityTurnKey(candidate) === activityTurnKey(message))
              .map(messageText).join("\n")
            : "";
          const traceOnlyFragment = message.role === "assistant" && !ownsActivity
            && !setupRequirementsByMessage.has(messageIndex) && message.parts.every(part =>
            part.type === "reasoning" || part.type === "dynamic-tool" || part.type === "step-start" || part.type === "text" && !part.text.trim())
            && (!traceOwner || shown.length === 0);
          const questionGone = questionOwnerGone(message);
          const showMessage = (ownsActivity || bubbleVisible(message, sentPast, questionGone)
            || setupRequirementsByMessage.has(messageIndex)) && !traceOnlyFragment;
          const activityRunning = running && activeKey === activityTurnKey(message);
          const backgroundAgents = traceOwner && !activityRunning
            ? activityParts.filter(isBackgroundAgentPart)
            : [];
          const setupRequirements = setupRequirementsByMessage.get(messageIndex) ?? [];
          const finalSetupRequirement = setupRequirements.at(-1);
          const inputResponses = inputResponseMessages(message);
          const responseByPartIndex = new Map(inputResponses.map(response => [response.partIndex, response]));
          const interleavedInputParts = new Map<number, EveDynamicToolPart>();
          if (message.role === "assistant" && inputResponses.length > 0) {
            for (const [partIndex, part] of message.parts.entries()) {
              if (part.type === "dynamic-tool" && pendingInputRequest(part)
                && part.toolMetadata?.eve?.inputRequest?.kind !== "question") {
                interleavedInputParts.set(partIndex, part);
              }
            }
          }
          const finalSetupRequirementIsInterleaved = finalSetupRequirement?.messageIndex === messageIndex
            && interleavedInputParts.get(finalSetupRequirement.partIndex)?.toolCallId === finalSetupRequirement.part.toolCallId;
          const answerSteers = message.role === "assistant" ? steers.byAnswer.get(messageIndex) ?? [] : [];
          const steersByPartIndex = new Map<number, number[]>();
          for (const steer of answerSteers) steersByPartIndex.set(steer.partIndex, [...steersByPartIndex.get(steer.partIndex) ?? [], steer.messageIndex]);
          const canInterleaveInputs = message.role === "assistant" && (inputResponses.length > 0 || answerSteers.length > 0);
          const interleavedActionIds = new Set([...interleavedInputParts.values()].map(part => part.toolCallId));
          const actionParts = connectionActions(activityParts, activityRunning)
            .filter(({ source }) => !automationSetupActionIds.has(source.toolCallId) && !interleavedActionIds.has(source.toolCallId));
          const currentActivity = currentActivityLabel(activityParts, sessionId);
          const outcome = answering ? null : turnOutcome(drawnMessages, messageIndex, runs);
          // Replies written one after another share one row of actions, under the last of them.
          const nextReply = message.role === "assistant" ? nextDrawn(messageIndex) : undefined;
          const showAnswerActions = message.role === "assistant" && !answering
            && (messageTimestamps?.has(message.id) || messageText(message).length > 0)
            && !(nextReply?.role === "assistant" && messageText(nextReply).length > 0
              && message.metadata?.turnId !== undefined && nextReply.metadata?.turnId !== undefined);
          const workKey = `${sessionId ?? ""}:${activityTurnKey(message)}`;
          const priorWork = openWork.current[workKey];
          // Like Devin, a live turn shows its steps until it finishes.
          const run = runs?.find(run => run.id === message.metadata?.turnId);
          // A stopped turn keeps its steps as they were, as Devin's does.
          const stoppingTurn = stoppingKey !== undefined && activityTurnKey(message) === stoppingKey;
          const halted = !agentChat && (stoppingTurn || run?.status === "stopped" || run?.status === "cancelled");
          const workOpen = priorWork?.running && !activityRunning && !halted ? false : priorWork?.open ?? (activityRunning && !agentChat && connectionWaitStatus === undefined && instructions === undefined);
          if (ownsActivity) openWork.current[workKey] = { open: workOpen, running: activityRunning };
          const settled = run === undefined || run.status === "running" ? settledTurns.get(activityTurnKey(message)) : undefined;
          const runSeconds = settled?.seconds ?? seconds?.get(message.metadata?.turnId ?? "")
            ?? (run === undefined ? undefined : runWorkedSeconds(run));
          const activityNode = (leading?: ReactNode) => (
            <TurnActivity key={workKey} leading={leading} running={activityRunning} waiting={connectionWaitStatus !== undefined} seconds={runSeconds}
              startedAt={run?.status === "running" ? Date.parse(run.startedAt) + (waits?.get(run.id) ?? 0) : undefined}
              pausedAt={run?.status === "running" ? openWaits?.get(run.id) : undefined}
              showCurrent={!activityRunning || liveSteer === undefined}
              status={stoppingTurn && !agentChat ? "stopped" : settled?.status ?? run?.status}
              current={currentActivity}
              initialOpen={workOpen}
              onOpenChange={(open) => { openWork.current[workKey] = { open, running: activityRunning }; }}
              actions={actionParts.length > 0 ? actionParts.map(({ part, source: sourcePart }) => {
                const source = activityEntries.find(entry => entry.part === sourcePart);
                const sourceMessage = source === undefined ? undefined : drawnMessages[source.messageIndex];
                if (source === undefined || sourceMessage === undefined) return null;
                return <Part
                  key={part.toolCallId} part={part} role="assistant" origin={origin} running={activityRunning}
                  answered={false} continued={continuedAfterInputRequest(drawnMessages, source.messageIndex, sourceMessage.parts, source.partIndex)}
                  sentPast={source.messageIndex < lastDrawnUserIndex} canConnect={canConnect}
                  sessionId={sessionId} getToken={getToken} runs={runs}
                  questionGone={questionOwnerGone(sourceMessage)}
                  turnStatus={runs?.find(run => run.id === sourceMessage.metadata?.turnId)?.status}
                  approvalTurnId={approvalTurnId(sourceMessage)}
                  approvalDeadline={approvalDeadlines?.get(part.toolMetadata?.eve?.inputRequest?.requestId ?? "")}
                  onApprovalExpired={onApprovalExpired} onInputResponses={onInputResponses}
                />;
              }) : undefined}>
              {() => <>
              {instructions !== undefined && <pre className="whitespace-pre-wrap break-words font-sans text-body text-muted-foreground">{instructions}</pre>}
              {automationPrompt && run?.error && <p>{agentErrorMessage(run.error, "Run failed.")}</p>}
              <ImageGallery>
              {activityEntries.map(({ part }, index) => {
                if (isBackgroundAgentPart(part) && backgroundAgents.includes(part)) return null;
                const group = activityGroupAt(activityParts, index, activityRunning);
                if (group === null) return null;
                if (group !== undefined) return <ActivityGroup key={`group-${index}`} activities={group} />;
                if (part.type === "reasoning" || part.type === "text") return part.type === "text" || automationWorkNotes.has(part)
                  ? <div className="text-muted-foreground text-page-subtitle" key={`note-${index}`}><MessageResponse components={assistantMarkdownComponents}>{part.text}</MessageResponse></div>
                  : null;
                if (isSubagentTool(part.toolName)) return <SubagentActivity key={part.toolCallId}
                  activity={activity(part, activityRunning)} call={subagentCalls?.get(part.toolCallId)}
                  callId={part.toolCallId} getToken={getToken} sessionId={sessionId} />;
                return <div className="flex flex-col gap-1" key={part.toolCallId}>
                  <Activity {...activity(part, activityRunning)} />
                  <Screens media={stepMedia(part, shown)} thumb />
                </div>;
              })}
              </ImageGallery>
              </>}
            </TurnActivity>
          );

          const textPartIndexesBeforeInputs = new Set<number>();
          const assistantInputNodes: ReactNode[] = [];
          const activityMarked = ownsActivity && message.role === "assistant" && claimTurnMark();
          // The question stays Puffle's own row and the answer the person's
          // own bubble, so neither reads as something the other one said.
          const responseNode = (response: InputResponseMessage) => (
            <Fragment key={response.id}>
              <Message data-message-id={response.questionId} from="assistant">
                {claimTurnMark() && <TurnMark avatarPath={agentAvatarPath} />}
                <MessageContent className="w-full break-words">
                  <p>{response.question}</p>
                </MessageContent>
              </Message>
              <Message data-message-id={response.id} from="user">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <MessageContent className="break-words">
                    <UserText text={response.text} />
                  </MessageContent>
                </div>
              </Message>
            </Fragment>
          );
          const automationSetupNode = () => (
            <section
              aria-label="Agent setup required"
              className="not-prose rounded-xl border border-border bg-muted/20 p-3"
              key={`${rowKey}-automation-setup`}
            >
              <h3 className="text-item-title text-text-primary">Finish setting up your apps</h3>
              <p className="mt-1 text-caption text-text-secondary">
                Complete these steps so Puffle can create this agent.
              </p>
              <div className="mt-3 flex flex-col gap-2">
                {setupRequirements.map((requirement) => {
                  const requirementMessage = drawnMessages[requirement.messageIndex]!;
                  const requirementAnswering = running && requirementMessage === messages.at(-1);
                  return <Part
                    answered={!requirementAnswering && answers(requirementMessage)}
                    approvalDeadline={approvalDeadlines?.get(requirement.part.toolMetadata?.eve?.inputRequest?.requestId ?? "")}
                    canConnect={canConnect}
                    continued={continuedAfterInputRequest(
                      drawnMessages,
                      requirement.messageIndex,
                      requirementMessage.parts,
                      requirement.partIndex
                    )}
                    key={`${requirementMessage.id}-${requirement.part.toolCallId}`}
                    onApprovalExpired={onApprovalExpired}
                    onInputResponses={onInputResponses}
                    part={requirement.part}
                    origin={origin}
                    role={requirementMessage.role}
                    running={running}
                    sentPast={requirement.messageIndex < lastDrawnUserIndex}
                    sessionId={sessionId}
                    getToken={getToken}
                    runs={runs}
                    questionGone={questionOwnerGone(requirementMessage)}
                    subagentCall={subagentCalls?.get(requirement.part.toolCallId)}
                    turnStatus={runs?.find((run) => run.id === requirementMessage.metadata?.turnId)?.status}
                    approvalTurnId={approvalTurnId(requirementMessage)}
                  />;
                })}
              </div>
            </section>
          );
          const inputPartNode = (part: EveDynamicToolPart, partIndex: number) => {
            const setupRequirement = setupRequirements.find((candidate) =>
              candidate.messageIndex === messageIndex && candidate.partIndex === partIndex
            );
            if (setupRequirement !== undefined) {
              return finalSetupRequirement === setupRequirement ? automationSetupNode() : null;
            }
            const continued = continuedAfterInputRequest(drawnMessages, messageIndex, message.parts, partIndex);
            if (part.toolMetadata?.eve?.inputRequest?.kind === "tool-approval"
              && (continued || part.state !== "approval-requested")) return null;
            return <Message data-message-id={`${message.id}:input:${part.toolCallId}`} from="assistant"
              key={`${rowKey}:input:${part.toolCallId}`}>
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                {claimTurnMark() && <TurnMark avatarPath={agentAvatarPath} />}
                <MessageContent className="w-full break-words">
                  <Part answered={false} approvalDeadline={approvalDeadlines?.get(part.toolMetadata?.eve?.inputRequest?.requestId ?? "")}
                    canConnect={canConnect} continued={continued}
                    getToken={getToken} onApprovalExpired={onApprovalExpired} onInputResponses={onInputResponses} origin={origin}
                    part={part} questionGone={questionGone} role="assistant" running={running} runs={runs} sentPast={sentPast} sessionId={sessionId}
                    subagentCall={subagentCalls?.get(part.toolCallId)} turnStatus={runs?.find(run => run.id === message.metadata?.turnId)?.status}
                    approvalTurnId={approvalTurnId(message)} />
                </MessageContent>
              </div>
            </Message>
          };
          // Project each question receipt and approval where Eve recorded its
          // dynamic part. Text between two inputs stays between those rows.
          if (canInterleaveInputs) {
            const finalInputPartIndex = Math.max(...responseByPartIndex.keys(), ...interleavedInputParts.keys(), ...steersByPartIndex.keys());
            let leadingTextParts: { index: number; text: string }[] = [];
            for (const [index, part] of [...message.parts.entries(), [message.parts.length, undefined] as const]) {
              const response = responseByPartIndex.get(index);
              const inputPart = interleavedInputParts.get(index);
              const steerRows = steersByPartIndex.get(index) ?? [];
              if (response !== undefined || inputPart !== undefined || steerRows.length > 0) {
                if (leadingTextParts.length > 0) {
                  const firstPartIndex = leadingTextParts[0]!.index;
                  assistantInputNodes.push(<Message
                    data-message-id={`${message.id}:before-input-response:${firstPartIndex}`}
                    from="assistant"
                    key={`${rowKey}:before-input-response:${firstPartIndex}`}
                  >
                    {claimTurnMark() && <TurnMark avatarPath={agentAvatarPath} />}
                    <MessageContent
                      className="w-full break-words"
                      data-read-aloud-content={message.id}
                      data-answer-selection={onQuote !== undefined ? "" : undefined}
                      onKeyUp={onQuote === undefined ? undefined : (event) => captureSelection(event.currentTarget)}
                      onPointerUp={onQuote === undefined ? undefined : (event) => captureSelection(event.currentTarget)}
                    >
                      {leadingTextParts.map(({ index: textIndex, text }) => (
                        <PaintedText key={`${rowKey}:before-input-response:${textIndex}`} turnId={message.metadata?.turnId}
                          onPaint={onTextPaint} measure={message.metadata?.turnId !== undefined && shouldMeasureTextPaint?.(message.metadata.turnId) === true}>
                          <AssistantReply answered={replyAnswered} streaming={false} text={channelAssistantMessageText(text, origin)} />
                        </PaintedText>
                      ))}
                    </MessageContent>
                  </Message>);
                  leadingTextParts = [];
                }
                for (const steerIndex of steerRows) assistantInputNodes.push(renderRow(drawnMessages[steerIndex]!, steerIndex, true));
                if (response !== undefined) assistantInputNodes.push(responseNode(response));
                if (inputPart !== undefined) assistantInputNodes.push(inputPartNode(inputPart, index));
              } else if (part !== undefined && index < finalInputPartIndex && part.type === "text" && part.text.trim()) {
                textPartIndexesBeforeInputs.add(index);
                leadingTextParts.push({ index, text: part.text });
              }
            }
          }

          const markedHere = showMessage && claimTurnMark();
          const compactAfter = compactAfterKeys.has(transcriptMessageKey(message));
          // A grouped steer inside its answer takes back the answer's row gap,
          // and the last one also the gap to the answer's empty content below it.
          const inlineCompactSpacing = inline !== true ? !managedRows && "-mb-4"
            : steerEndsAnswer(messageIndex) ? agentChat ? "-mb-3" : "-mb-6"
            : agentChat ? "-mb-1" : "-mb-4";
          const userTimestamp = automatedUser && !automationPrompt.repair ? automationPrompt.occurredAt ?? messageTimestamps?.get(message.id) : messageTimestamps?.get(message.id);
          // A run the agent started by itself is a line in its thread, not something the person said.
          const runLine = agentChat && automatedUser;
          // Copy sits under the bubble, right of the time, with its icon flush with the bubble's edge.
          const userCopyActions = message.role === "user" && !automatedUser && userCopyText.length > 0 ? (
            <MessageActions
              className={cn("-mr-1.5 -ml-1 shrink-0", MESSAGE_ACTIONS_TONE, MESSAGE_ACTIONS_REVEAL, "group-focus-within/message:opacity-100")}
              data-message-toolbar=""
            >
              <CopyAction compact label="Copy message" text={userCopyText} />
            </MessageActions>
          ) : null;
          const renderedMessage = (showMessage || assistantInputNodes.length > 0) && (runLine ? (
            <div
              className="group flex justify-center"
              data-automation-run-at={automationPrompt.occurredAt}
              data-message-id={message.id}
              data-turn-id={transcriptMessageKey(message)}
            >
              {/* Like any message, the run shows its time on hover; it sits beside the line so the line stays centred. */}
              <span className="relative">
                <p className="text-center text-caption text-muted-foreground" data-agent-run-line="">{automationRunText(automationPrompt, false)}</p>
                {!automationPrompt.repair && (
                  <MessageTimestamp className="absolute top-0 left-full ml-2 whitespace-nowrap" iso={automationPrompt.occurredAt ?? messageTimestamps?.get(message.id)} />
                )}
              </span>
            </div>
          ) : <Message
                className={cn("group/message", compactAfter && "group/bubble relative hover:z-10 focus-within:z-20", compactAfter && inlineCompactSpacing)}
                data-message-id={message.id}
                data-automation-run-at={automatedUser ? automationPrompt.occurredAt : undefined}
                from={message.role}
                {...(message.role === "user" ? { "data-turn-id": transcriptMessageKey(message) } : {})}
              >
              <div className={cn("flex min-w-0 flex-1 flex-col gap-2", canInterleaveInputs && ROW_SPACING[agentChat ? "agent" : "chat"].gap)}>
                {message.role === "assistant" && assistantInputNodes}
                {message.role === "user" && messageOrigin !== undefined && (
                  <div className="flex items-center self-end">
                    <ChatOriginBadge origin={messageOrigin} />
                  </div>
                )}
                {/* The desktop work itself, in the chat rather than only in the
                    live pane, so an answer about a screen arrives with the screen
                    and still has it once the computer has moved on. */}
                <ImageGallery>
                <Screens media={shown} replyText={replyText} />
                <div className="relative min-w-0">
                <MessageContent
                  tabIndex={compactAfter ? 0 : undefined}
                  data-read-aloud-content={message.role === "assistant" ? message.id : undefined}
                  className={cn(
                    "break-words",
                    // The answer column spans the reading width so a fenced
                    // code surface can centre itself independently of a short
                    // paragraph before or after it.
                    message.role === "assistant" && "w-full"
                  )}
                  data-answer-selection={message.role === "assistant" && onQuote !== undefined ? "" : undefined}
                  onKeyUp={
                    message.role === "assistant" && onQuote !== undefined
                      ? (event) => captureSelection(event.currentTarget)
                      : undefined
                  }
                  onPointerUp={
                    message.role === "assistant" && onQuote !== undefined
                      ? (event) => captureSelection(event.currentTarget)
                      : undefined
                  }
                >
                  {message.parts.map((part, index) => {
                    if (textPartIndexesBeforeInputs.has(index)) return null;
                    const setupRequirement = setupRequirements.find((candidate) =>
                      candidate.messageIndex === messageIndex && candidate.partIndex === index
                    );
                    if (setupRequirement !== undefined && setupRequirement !== finalSetupRequirement) return null;
                    if (setupRequirement !== undefined && setupRequirement === finalSetupRequirement) {
                      return finalSetupRequirementIsInterleaved ? null : automationSetupNode();
                    }
                    // All remaining assistant work belongs to the turn's single box.
                    if (message.role === "assistant" && (part.type === "reasoning" || part.type === "dynamic-tool")) return null;
                    return <Part
                      paintTurnId={message.metadata?.turnId}
                      onTextPaint={onTextPaint}
                      measureTextPaint={message.role === "assistant" && message.metadata?.turnId !== undefined && shouldMeasureTextPaint?.(message.metadata.turnId) === true}
                      answered={answered}
                      approvalDeadline={part.type !== "dynamic-tool" ? undefined : approvalDeadlines?.get(part.toolMetadata?.eve?.inputRequest?.requestId ?? "")}
                      canConnect={canConnect}
                      continued={continuedAfterInputRequest(drawnMessages, messageIndex, message.parts, index)}
                      key={part.type === "dynamic-tool" ? `${rowKey}-${part.toolCallId}` : `${rowKey}-${index}`}
                      onApprovalExpired={onApprovalExpired}
                      onInputResponses={onInputResponses}
                      part={part}
                      origin={message.role === "user" ? messageOrigin : origin}
                      role={message.role}
                      replyAnswered={replyAnswered}
                      running={running}
                      sentPast={sentPast}
                      sessionId={sessionId}
                      getToken={getToken}
                      runs={runs}
                      questionGone={questionGone}
                      subagentCall={part.type === "dynamic-tool" ? subagentCalls?.get(part.toolCallId) : undefined}
                      turnStatus={runs?.find((run) => run.id === message.metadata?.turnId)?.status}
                      approvalTurnId={approvalTurnId(message)}
                    />;
                  })}
                  {/* A transport failure has no rejection receipt. Preserve the
                      workspace's uncertainty instead of claiming it was refused. */}
                  {(message.metadata?.status === "failed" || unconfirmedMessageIds?.has(message.id)) && (
                    <div className="flex items-center justify-end gap-2">
                      <p className="composer-error">{unconfirmedMessageIds?.has(message.id) ? "Delivery unconfirmed." : "Failed to send."}</p>
                      {onRetryMessage !== undefined && (
                        <button
                          className="text-muted-foreground text-caption underline underline-offset-2"
                          onClick={() => onRetryMessage(retryMessage(message))}
                          type="button"
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}
                </MessageContent>
                {/* A grouped message's time and copy float over its top edge on
                    hover or focus, so they take no room between the bubbles. A steer
                    drawn inside an answer is inside that answer's group/message,
                    so these follow the bubble's own group instead. */}
                {compactAfter && message.role === "user" && (userTimestamp !== undefined || userCopyActions !== null) && (
                  <div
                    className={cn(
                      "absolute right-0 bottom-full z-20 flex h-8 translate-y-1/2 items-center gap-1 rounded-lg border border-border bg-popover pr-1 pl-2.5 text-caption shadow-[var(--puffle-shadow)]",
                      "pointer-events-none opacity-0 transition-opacity group-hover/bubble:pointer-events-auto group-hover/bubble:opacity-100 group-focus-within/bubble:pointer-events-auto group-focus-within/bubble:opacity-100"
                    )}
                    data-message-overlay=""
                  >
                    <MessageTimestamp className="opacity-100!" iso={userTimestamp} />
                    {userCopyActions}
                  </div>
                )}
                </div>
                </ImageGallery>
                {backgroundAgents.length > 0 && (
                  <section aria-label="Background work" className="flex flex-col gap-2 rounded-lg border border-border p-3">
                    <h3 className="text-item-title">Background work</h3>
                    {backgroundAgents.map(part => <SubagentActivity key={part.toolCallId}
                      activity={activity(part)} call={subagentCalls?.get(part.toolCallId) ??
                        (backgroundLookup?.key === backgroundLookupKey ? backgroundLookup.calls.get(part.toolCallId) : undefined)}
                      callId={part.toolCallId} getToken={getToken} sessionId={sessionId}
                      sharedLookup={activityTurnKey(message) === recentBackgroundTurnKey ? {
                        complete: backgroundLookup?.key === backgroundLookupKey,
                        slow: slowBackgroundLookup === backgroundLookupAttempt,
                        retry: retryBackgroundLookup
                      } : undefined}
                      autoOpen={activityTurnKey(message) === recentBackgroundTurnKey} />)}
                  </section>
                )}
                {/* Where the answer came from, once the turn has settled: the
                    pages its searches read, whether or not the answer names
                    them. Only on turns that were questions; action turns keep
                    the links out of the way. */}
                {message.role === "assistant" && !answering && !activityRunning && (
                  <TurnSources sessionId={sessionId} sources={sources} userText={turnUserText.get(activityTurnKey(message)) ?? ""} />
                )}
                {ownsActivity && message.role === "assistant"
                  ? <div key={workKey} className="order-first min-w-0" data-turn-loader={turnLoader === undefined ? undefined : ""}>{activityNode(activityMarked ? <TurnMark avatarPath={agentAvatarPath} loader={turnLoader} onSettled={settleLoader} /> : undefined)}</div>
                  : markedHere && <div className="order-first" data-turn-loader={turnLoader === undefined ? undefined : ""}><TurnMark avatarPath={agentAvatarPath} loader={turnLoader} onSettled={settleLoader} /></div>}
                {/* An answer worth keeping is worth taking out of the page, and the
                    row only appears once the turn that wrote it has settled. */}
                {showAnswerActions && (
                    <div className="flex items-center gap-2">
                      <AnswerActions
                        messageId={message.id}
                        readIds={groupedReplies(messageIndex).map(reply => reply.id)}
                        sessionId={sessionId}
                        className={onlyAnswer ? undefined : MESSAGE_ACTIONS_REVEAL}
                        onRate={onRate === undefined ? undefined : (rating) => onRate(message.id, rating)}
                        rating={ratings?.[message.id]}
                        text={groupedReplies(messageIndex).map(messageText).join("\n\n")}
                      />
                      <MessageTimestamp iso={messageTimestamps?.get(message.id)} />
                    </div>
                )}
              {message.role === "user" && !compactAfter && (
                <div className="flex h-7 items-center gap-1 self-end text-caption">
                  <MessageTimestamp iso={userTimestamp} />
                  {userCopyActions}
                </div>
              )}
            </div>
          </Message>);
          // An agent run that ended before any reply has only its trigger
          // message to own the work. The work is Puffle's, so it takes the
          // reply's place under the trigger rather than the trigger's column.
          const userOwnedActivity = ownsActivity && message.role === "user";
          const userActivityMarked = !agentChat && agentAvatarPath !== undefined && userOwnedActivity && !markedTurns.has(activityTurnKey(message));
          if (userActivityMarked) markedTurns.add(activityTurnKey(message));
          // Interleaved answers were already drawn above; drawing them again
          // here would claim the turn's mark for a row that is never shown.
          const inputResponseNodes = message.role === "assistant" && canInterleaveInputs ? [] : inputResponses.map(responseNode);
          // A turn answered only by its outcome still opens on Puffle's mark.
          const outcomeMarked = outcome?.reply === true && !agentChat && agentAvatarPath !== undefined && !markedTurns.has(activityTurnKey(message));
          if (outcomeMarked) markedTurns.add(activityTurnKey(message));
          const liveSteerMarked = messageIndex === liveSteer && !agentChat && agentAvatarPath !== undefined && activeKey !== undefined && !markedTurns.has(activeKey);
          if (liveSteerMarked) markedTurns.add(activeKey);
          return (
            <Fragment key={rowKeys[messageIndex]}>
              {renderedMessage}
              {messageIndex === liveSteer && agentChat && (
                <Message data-message-id={`${message.id}:live-activity`} from="assistant">
                  <div className={cn("flex min-w-0 items-center gap-2 text-muted-foreground text-body", agentChat ? cn(AGENT_BUBBLE, "w-fit") : "py-1")} data-agent-bubble={agentChat ? "" : undefined}>
                    {/* The turn's one mark stays at its start; this row carries it only when nothing above did. */}
                    {liveSteerMarked && <TurnMark avatarPath={agentAvatarPath} loader={loader?.clock} onSettled={settleLoader} />}
                    <TurnActivityCurrent current={currentActivityLabel(liveActivityParts, sessionId)} waiting={connectionWaitStatus !== undefined} />
                  </div>
                </Message>
              )}
              {message.role === "user" && (tasksByTurn.get(message.metadata?.turnId ?? "") ?? EMPTY_AGENT_TASKS).map(task => (
                <div key={task.runId} className="rounded-lg border p-3 text-body" data-agent-task={task.runId}>
                  <p className="font-medium" role="status">{task.agentName}: {task.state === "working" ? "Working" : task.state === "needs_person" ? "Needs your help" : task.state === "completed" ? "Finished" : "Could not finish"}</p>
                  {task.result ? <MessageResponse components={assistantMarkdownComponents}>{automationResultText(task.result) ?? task.result}</MessageResponse> : null}
                  {task.state === "failed" && !task.result ? <p>This task stopped before all checks finished. Your completed work is saved.</p> : null}
                  {task.permission && canConnect ? <MentionTaskPermission key={task.permission.requestId} permission={task.permission} />
                    : task.state === "needs_person" || task.state === "failed" ? <a className="underline" href={`/agents/${encodeURIComponent(task.automationId)}`}>Open task{task.state === "needs_person" ? " to continue" : " details"}</a> : null}
                </div>
              ))}
              {userOwnedActivity && (
                <Message data-message-id={`${message.id}:activity`} from="assistant">
                  <div className="min-w-0">{activityNode(userActivityMarked ? <TurnMark avatarPath={agentAvatarPath} loader={turnLoader} onSettled={settleLoader} /> : undefined)}</div>
                </Message>
              )}
              {outcome !== null && outcome.reply && (
                <Message data-message-id={`${message.id}:outcome`} data-turn-outcome="reply" from="assistant">
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    {outcomeMarked && <div className="order-first"><TurnMark avatarPath={agentAvatarPath} /></div>}
                    <MessageContent className="w-full break-words">
                      <AssistantReply streaming={false} text={outcome.text} />
                    </MessageContent>
                    {messageIndex >= lastDrawnUserIndex && (failureActions?.(outcome.text) ?? []).length > 0 && (
                      <div className="flex flex-wrap gap-2" data-failure-actions="">
                        {failureActions!(outcome.text).map(action => (
                          <ActionButton
                            aria-label={action.name}
                            disabled={action.disabled}
                            key={action.label}
                            onClick={action.onClick}
                            size="sm"
                            variant="outline"
                          >
                            {action.label}
                          </ActionButton>
                        ))}
                      </div>
                    )}
                  </div>
                </Message>
              )}
              {outcome !== null && !outcome.reply && (agentChat || outcome.text !== STOPPED_NOTICE) && (
                <p
                  className={cn("flex items-center gap-2 text-muted-foreground text-caption", message.role === "assistant" || userOwnedActivity ? undefined : runLine ? "self-center" : "self-end")}
                  data-turn-outcome=""
                >
                  {run?.status === "stopped" ? <StopIcon aria-hidden className="size-3 shrink-0 fill-current" /> : <CircleAlertIcon aria-hidden className="size-3.5 shrink-0" />}
                  <span>{outcome.text}</span>
                </p>
              )}
              {/* A failure recorded after the reply finished sits under the
                  turn's last message, and never changes the reply above it. */}
              {drawnMessages[messageIndex + 1]?.metadata?.turnId !== message.metadata?.turnId
                && (laterEndingsByTurn.get(message.metadata?.turnId ?? "") ?? EMPTY_LATER_ENDINGS).map(ending => (
                <p
                  key={`${ending.state}:${ending.at ?? ""}`}
                  className={cn("text-muted-foreground text-caption", message.role === "assistant" || userOwnedActivity ? undefined : "self-end")}
                  data-later-ending=""
                >
                  {laterEndingNotice(ending)}
                </p>
              ))}
              {(message.role !== "assistant" || !canInterleaveInputs) && inputResponseNodes}
              {statusInLastRow && messageIndex === lastRowIndex && statusLine}
            </Fragment>
          );
        })}
        </TranscriptRows>
        <ConnectorMemoryApprovals
          groups={groupConnectorMemoryProposals(memoryProposals)}
          pendingId={memoryDecisionPending}
          onDecision={onMemoryDecision}
        />
        {agentEditProposals.map(proposal => (
          <AgentEditApproval
            key={proposal.proposalId}
            pending={agentEditPending === proposal.proposalId}
            proposal={proposal}
            onDecision={onAgentEditDecision}
          />
        ))}
        {/* A paused call is turn activity, and eve's sign-in wait can read idle, so
            the waiting line does not depend on either: it shows whenever a wait is open. */}
        {agentChat ? <>
          {connectionWaitStatus !== undefined && (
            <div className={cn("flex items-center gap-2 text-muted-foreground text-body", AGENT_BUBBLE, "w-fit")} data-agent-bubble="" data-connection-wait="">
              <StatusDot tone="warning" />
              <p className="min-w-0" role="status">{connectionWaitStatus}</p>
            </div>
          )}
          {pending && connectionWaitStatus === undefined && (
            <div className={cn("flex items-center gap-2 text-muted-foreground text-body", AGENT_BUBBLE, "w-fit")} data-agent-bubble="">
              <span role="status"><ThinkingVerb /></span>
            </div>
          )}
        </> : (!statusInLastRow || drawnMessages.length === 0) && statusLine}
      </ConversationContent>
      {selection !== null && (
        <SelectionActions
          onAdd={quoteSelection}
          selection={selection}
        />
      )}
      <TurnNavigator origin={origin} replies={turnReplies} turns={turns} />
      {automationRunAt !== undefined && <AutomationRunPosition at={automationRunAt} messageCount={drawnMessages.length}
        messageKey={automationAnchor === undefined ? undefined : transcriptMessageKey(automationAnchor)} />}
      {sessionId && <PreserveReadingPosition sessionId={sessionId} turnCount={turns.length} />}
      <FollowNewestLine />
      {((sessionId !== undefined && drawnMessages.length === 0) || (!managedRows && initialAtBottom)) && (
        <TranscriptPosition
          sessionId={sessionId}
          initialAtBottom={initialAtBottom}
          running={running}
        />
      )}
      <TranscriptPerformance
        messages={drawnMessages.length}
        parts={drawnMessages.reduce((count, message) => count + message.parts.length, 0)}
        renderStartedAt={renderStartedAt}
        running={running}
        sessionId={sessionId}
      />
      {managedRows ? <WindowedScrollButton /> : <ConversationScrollButton aria-label="Scroll to the newest message" />}
    </Conversation>
    </TranscriptWindowProvider>
    </ToolCallDetailsContext.Provider>
    </SecretSavedContext.Provider>
  );
}

export interface ConnectorMemoryProposalGroup {
  id: string;
  connector: string;
  proposals: MemoryProposal[];
}

export function groupConnectorMemoryProposals(
  proposals: readonly MemoryProposal[]
): ConnectorMemoryProposalGroup[] {
  const groups = new Map<string, ConnectorMemoryProposalGroup>();
  for (const proposal of proposals) {
    const connector = /^connections\/([^/]+)\//u.exec(proposal.path)?.[1];
    if (connector === undefined || proposal.proposalGroupId === null) continue;
    const existing = groups.get(proposal.proposalGroupId);
    if (existing) existing.proposals.push(proposal);
    else groups.set(proposal.proposalGroupId, {
      id: proposal.proposalGroupId,
      connector,
      proposals: [proposal]
    });
  }
  return [...groups.values()].sort((a, b) =>
    a.proposals[0]!.proposedAt.localeCompare(b.proposals[0]!.proposedAt)
  );
}

function connectorLabel(slug: string): string {
  return connectionDisplayName(slug);
}

type MemoryDecision = (proposalGroupId: string, decision: "approve" | "reject") => void | Promise<void>;

/** One note is a single line that opens on click; two or more fold into a counted row that opens one per click. */
function ConnectorMemoryApprovals({ groups, pendingId, onDecision }: {
  groups: readonly ConnectorMemoryProposalGroup[];
  pendingId: string | null;
  onDecision?: MemoryDecision;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) => setOpen(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const card = (group: ConnectorMemoryProposalGroup) => (
    <ConnectorMemoryApproval expanded={open.has(group.id)} group={group} key={group.id}
      onDecision={onDecision} onToggle={() => toggle(group.id)} pending={pendingId === group.id} />
  );
  if (groups.length <= 1) return groups.map(card);
  const folded = groups.filter(group => !open.has(group.id));
  return <>
    {groups.filter(group => open.has(group.id)).map(card)}
    {folded.length > 0 && <div>
      <button aria-expanded={false} aria-label={`Show what Puffle learned, ${folded.length} waiting`}
        className={cn(CHAT_CARD_SURFACE, CHAT_CARD_ROW, "w-full cursor-pointer text-left transition-colors hover:bg-[var(--hover)]")}
        onClick={() => toggle(folded[0]!.id)} type="button">
        <span className="flex h-6 min-w-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--tag)] px-1.5 text-chip tabular-nums text-puffle">{folded.length}</span>
        <span className="min-w-0 flex-1 truncate text-item-title text-puffle">Save what Puffle learned</span>
        <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-puffle-muted" />
      </button>
    </div>}
  </>;
}

function ConnectorMemoryApproval({
  expanded,
  group,
  onToggle,
  pending,
  onDecision
}: {
  expanded: boolean;
  group: ConnectorMemoryProposalGroup;
  onToggle: () => void;
  pending: boolean;
  onDecision?: MemoryDecision;
}) {
  const label = connectorLabel(group.connector);
  const reasons = [...new Set(group.proposals.map(proposal => proposal.reason.trim()).filter(Boolean))];
  const actions = <>
    <ActionButton
      disabled={pending || onDecision === undefined}
      onClick={() => onDecision?.(group.id, "reject")}
      size="sm"
      variant="outline"
    >
      Don't save
    </ActionButton>
    <ActionButton
      disabled={pending || onDecision === undefined}
      onClick={() => onDecision?.(group.id, "approve")}
      size="sm"
      variant="primary"
    >
      {pending ? "Saving..." : `Save to ${label} memory`}
    </ActionButton>
  </>;
  if (!expanded) {
    return (
      <section
        aria-label={`Save ${label} memory`}
        className={cn(CHAT_CARD_SURFACE, CHAT_CARD_ROW, "flex-wrap gap-y-2 text-body")}
        data-connector-memory-approval=""
    >
        <button aria-expanded={false} className="flex min-w-0 flex-1 basis-56 cursor-pointer items-center gap-2 text-left" onClick={onToggle} type="button">
          <span className="min-w-0 truncate text-item-title text-puffle">Save what Puffle learned about {label}?</span>
          <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0 text-puffle-muted" />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-2">{actions}</div>
      </section>
    );
  }
  return (
    <section
      aria-label={`Save ${label} memory`}
      className={cn(CHAT_CARD_SURFACE, "grid gap-3 p-4 text-body")}
      data-connector-memory-approval=""
    >
      <ChatCardHeader eyebrow={`${label} \u00b7 Memory`} title={<>Save what Puffle learned?<span className="sr-only"> About {label}.</span></>}
        action={<IconButton aria-expanded aria-label="Collapse" onClick={onToggle}><ChevronDownIcon className="rotate-180" /></IconButton>}>
        <ChatCardDescription>
          {reasons[0] ?? `Puffle learned a reusable way this workspace uses ${label}.`} Saving this can help with similar tasks next time.
        </ChatCardDescription>
      </ChatCardHeader>
      <ApprovalSpecifics details={group.proposals.map(proposal => ({ label: proposal.path, value: proposal.content, block: true }))} />
      <ChatCardFooter>{actions}</ChatCardFooter>
    </section>
  );
}

function AgentEditApproval({
  proposal,
  pending,
  onDecision
}: {
  proposal: AgentEditProposal;
  pending: boolean;
  onDecision?: (proposalId: string, decision: "apply" | "dismiss" | "request_approval") => void | Promise<void>;
}) {
  const rows = agentEditRows(proposal.changes, proposal.before);
  const agent = proposal.agentName ?? "this agent";
  return (
    <section
      aria-label={`Change ${agent}`}
      className={cn(CHAT_CARD_SURFACE, "ml-7 grid gap-3 p-4 text-body")}
      data-agent-edit-approval=""
    >
      <ChatCardHeader eyebrow={proposal.agentName ?? "Agent"} title={<><span aria-hidden="true">Change this agent?</span><span className="sr-only">Change {agent}?</span></>}>
        <ChatCardDescription>{proposal.summary}</ChatCardDescription>
      </ChatCardHeader>
      <details className="min-w-0">
        <summary className="cursor-pointer text-puffle-muted">View change details</summary>
        <dl className="grid min-w-0 border-t border-border text-body">
          {rows.map(row => (
            <div className="grid grid-cols-[minmax(4rem,7rem)_1fr] gap-3 border-b border-border py-2" key={row.field}>
              <dt className="min-w-0 break-words text-puffle-muted">{row.label}</dt>
              <dd className="grid min-w-0 gap-1 break-words">
                <span className="max-h-40 overflow-y-auto whitespace-pre-wrap text-puffle-muted line-through">{row.before}</span>
                <span className="max-h-40 overflow-y-auto whitespace-pre-wrap text-puffle">{row.after}</span>
              </dd>
            </div>
          ))}
        </dl>
      </details>
      <ChatCardFooter>
        <ActionButton
          disabled={pending || onDecision === undefined}
          onClick={() => onDecision?.(proposal.proposalId, "dismiss")}
          size="sm"
          variant="outline"
        >
          Dismiss
        </ActionButton>
        <ActionButton
          disabled={pending || onDecision === undefined || (proposal.canApply === false && proposal.approvalRequested === true)}
          onClick={() => onDecision?.(proposal.proposalId, proposal.canApply === false ? "request_approval" : "apply")}
          size="sm"
          variant="primary"
        >
          {pending ? "Saving..." : proposal.canApply === false ? proposal.approvalRequested ? "Approval requested" : "Request owner approval" : "Apply change"}
        </ActionButton>
      </ChatCardFooter>
    </section>
  );
}

function MessageTimestamp({ iso, className }: { iso?: string; className?: string }) {
  const [mounted, setMounted] = useState(false);
  const absolute = iso === undefined ? undefined : formatAbsoluteMessageTimestamp(iso);
  useEffect(() => {
    setMounted(true);
  }, []);
  if (iso === undefined || absolute === undefined) return null;

  return (
    <Hint label={mounted ? absolute : undefined}>
      <time
        className={cn(
          "min-w-[4ch] text-muted-foreground text-caption opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
          className
        )}
        dateTime={iso}
    >
        {mounted ? formatMessageTimestamp(iso, new Date()) : "\u00a0"}
      </time>
    </Hint>
  );
}

function MentionTaskPermission({ permission }: { permission: NonNullable<ChatAgentTask["permission"]> }) {
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [recorded, setRecorded] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState(false);
  const [reconnect, setReconnect] = useState(false);
  const decide = async (decision: "approve" | "decline") => {
    if (inFlight.current || recorded) return;
    inFlight.current = true;
    setPending(true);
    setError(false);
    try {
      const expired = permission.intent.requestState === "expired"
        || permission.intent.requestState === "declined"
        || (permission.intent.expiresAt !== undefined && permission.intent.expiresAt <= Date.now());
      if (decision === "approve" && expired) await renewApprovalCard(permission.sessionId, permission.callId, true);
      else await answerApprovalCard(permission.sessionId, permission.callId, permission.requestId, decision);
      setRecorded(decision);
    } catch (cause) {
      inFlight.current = false;
      setReconnect(cause instanceof ApiError && cause.details?.reason === "account_unavailable");
      setError(true);
    }
    finally { setPending(false); }
  };
  const heading = approvalTitle(permission.intent);
  return <div className="grid gap-2 pt-2">
    <div className="grid gap-0.5">
      {heading.eyebrow !== null && <span className="text-caption text-puffle-muted">{heading.eyebrow}</span>}
      <p><span aria-hidden="true">{heading.title}</span><span className="sr-only">{approvalWording(permission.intent)}</span></p>
    </div>
    {permission.intent.details != null && permission.intent.details.length > 0 && <ApprovalSpecifics details={permission.intent.details} />}
    {recorded ? <p role="status">{recorded === "approve" ? "Continuing this check" : "Skipped this check. Continuing the remaining work."}</p>
      : <div className="flex gap-2">
        <ActionButton disabled={pending} onClick={() => { void decide("decline"); }} size="sm" variant="outline">Skip this check</ActionButton>
        <ActionButton disabled={pending} onClick={() => { void decide("approve"); }} size="sm" variant="primary">{pending ? "Continuing" : "Allow this check"}</ActionButton>
      </div>}
    {error ? <ChatCardAlert>Could not continue this check. Your work is saved. Try again.</ChatCardAlert> : null}
    {reconnect && permission.intent.reconnect ? <ApprovalAccountReconnect intent={permission.intent} sessionId={permission.sessionId} callId={permission.callId} /> : null}
  </div>;
}

function ApprovalAccountReconnect({ intent, sessionId, callId }: { intent: ApprovalIntent; sessionId: string; callId: string }) {
  const target = intent.reconnect;
  if (!target) return null;
  // This is the original saved account. ConnectionCard reads its current
  // state and obtains sign-in URLs and secure forms from the authenticated API.
  const part: EveDynamicToolPart = { type: "dynamic-tool", toolName: "workspace", toolCallId: `reconnect:${callId}`,
    state: "output-available", input: { action: "connection_connect", integration: target.service, scope: target.scope },
    output: { ok: true, status: "connected", service: target.service, scope: target.scope,
      accountId: target.accountId, reauthorize: true } };
  return <ConnectionCard part={part} enabled running={false} sessionId={sessionId} reconnectLabel="Reconnect" />;
}

function TranscriptPerformance({
  messages,
  parts,
  renderStartedAt,
  running,
  sessionId
}: {
  messages: number;
  parts: number;
  renderStartedAt: number;
  running: boolean;
  sessionId?: string;
}) {
  const { scrollRef } = useStickToBottomContext();
  const trace = useContext(ChatTraceContext);
  const lastScrollState = useRef<boolean | undefined>(undefined);
  const framePending = useRef(false);
  const context = useRef({ messages, parts, sessionId });
  context.current = { messages, parts, sessionId };

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const ownerWindow = scroll.ownerDocument.defaultView;
    const scheduleFrame = ownerWindow?.requestAnimationFrame?.bind(ownerWindow) ??
      ((callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
    const cancelFrame = ownerWindow?.cancelAnimationFrame?.bind(ownerWindow) ?? window.clearTimeout.bind(window);
    let pendingFrame: number | null = null;
    const onScroll = () => {
      if (framePending.current) return;
      framePending.current = true;
      const startedAt = performance.now();
      pendingFrame = scheduleFrame(() => {
        pendingFrame = null;
        framePending.current = false;
        observeTranscriptScrollFrame(startedAt, context.current);
        const atBottom = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 64;
        if (lastScrollState.current !== atBottom) {
          lastScrollState.current = atBottom;
          trace?.record("scroll", { reason: "update", at_bottom: atBottom, scroll_top: Math.max(0, Math.round(scroll.scrollTop)), scroll_height: scroll.scrollHeight, viewport_height: scroll.clientHeight });
        }
      });
    };
    scroll.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scroll.removeEventListener("scroll", onScroll);
      if (pendingFrame !== null) cancelFrame(pendingFrame);
      framePending.current = false;
    };
  }, [scrollRef, trace]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    // Counting a very large DOM can itself be expensive. Hydration and
    // projection cover live growth, while the DOM is counted once when the
    // turn settles instead of repeatedly traversing it during streaming.
    if (running) return;
    const ownerWindow = scroll.ownerDocument.defaultView;
    const scheduleFrame = ownerWindow?.requestAnimationFrame?.bind(ownerWindow) ??
      ((callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 0));
    const cancelFrame = ownerWindow?.cancelAnimationFrame?.bind(ownerWindow) ?? window.clearTimeout.bind(window);
    let frame: number | null = null;
    let observer: MutationObserver | null = null;
    const measure = () => {
      frame = null;
      const content = scroll.querySelector<HTMLElement>("[data-transcript-content]");
      if (content?.querySelector("[data-transcript-window]") && !content.querySelector("[data-transcript-window-row]")) {
        observer ??= new MutationObserver(() => {
          if (frame === null) frame = scheduleFrame(measure);
        });
        observer.observe(content, { childList: true, subtree: true });
        return;
      }
      observer?.disconnect();
      recordTranscriptMetric({
        ...context.current,
        domNodes: content?.querySelectorAll("*").length ?? 0,
        duration: performance.now() - renderStartedAt,
        name: "render"
      });
    };
    frame = scheduleFrame(measure);
    return () => {
      if (frame !== null) cancelFrame(frame);
      observer?.disconnect();
    };
  // `renderStartedAt` deliberately does not trigger this effect: it changes on
  // every parent render, while a DOM count belongs only to transcript size or
  // settlement changes.
  }, [messages, parts, running, scrollRef, sessionId]);

  return null;
}

export interface EarlierHistoryTarget { readonly messageKey: string }

/**
 * Older history loads by itself at most once per mount: one viewport fill and
 * one saved-place lookup. Scrolling up loads the rest.
 */
function EarlierHistory({ firstMessageKey, loading, onLoad, failureMessage, onRetry, maintainPosition = true }: {
  maintainPosition?: boolean;
  firstMessageKey?: string;
  loading?: TranscriptLoadingPhase;
  onLoad?: (target?: EarlierHistoryTarget) => Promise<boolean>;
  failureMessage?: string;
  onRetry?: () => void;
}) {
  const { scrollRef, stopScroll, state } = useStickToBottomContext();
  const windowed = useTranscriptWindow();
  const attemptedRestoreKey = useRef<string | undefined>(undefined);
  const restoreLoaded = useRef(false);
  const filledViewport = useRef(false);
  const pending = useRef(false);
  const position = useRef<{ height: number; top: number; firstMessageKey?: string } | null>(null);
  const load = useCallback(async (restoring = false, target?: EarlierHistoryTarget) => {
    if (!restoring) attemptedRestoreKey.current = undefined;
    const scroll = scrollRef.current;
    const read: (() => Promise<boolean> | void) | undefined = failureMessage === undefined
      ? onLoad === undefined ? undefined : () => onLoad(target)
      : onRetry;
    if (!scroll || read === undefined || loading || pending.current) return;
    pending.current = true;
    stopScroll();
    position.current = { height: scroll.scrollHeight, top: scroll.scrollTop, firstMessageKey };
    try {
      if (await read() === false) position.current = null;
    } finally {
      pending.current = false;
    }
  }, [failureMessage, firstMessageKey, loading, onLoad, onRetry, scrollRef, stopScroll]);

  useEffect(() => {
    if (firstMessageKey === undefined || loading) return;
    const frame = requestAnimationFrame(() => {
      const handle = windowed?.current;
      if (!handle?.needsEarlierHistory()) return;
      if (onLoad === undefined) {
        if (failureMessage === undefined) handle.cancelRestoration();
        return;
      }
      if (attemptedRestoreKey.current === firstMessageKey) return;
      if (restoreLoaded.current) {
        // The one restoring read did not reach the saved place. Reading on
        // through the chat to find it would move rows under the reader, so
        // open at the newest.
        if (failureMessage === undefined) handle.newest();
        return;
      }
      attemptedRestoreKey.current = firstMessageKey;
      const target = handle.restoreTargetKey();
      void load(true, target === undefined ? undefined : { messageKey: target });
      if (pending.current) restoreLoaded.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [failureMessage, firstMessageKey, load, loading, onLoad, windowed]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const prior = position.current;
    if (!scroll || prior === null || prior.firstMessageKey === firstMessageKey) return;
    if (maintainPosition) state.scrollTop = prior.top + scroll.scrollHeight - prior.height;
    position.current = null;
  }, [firstMessageKey, maintainPosition, scrollRef, state]);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || onLoad === undefined) return;
    let previousTop = scroll.scrollTop;
    let upwardInput = false;
    let touchY = 0;
    const loadAtBoundary = () => {
      if (upwardInput && scroll.scrollTop <= 96) {
        upwardInput = false;
        // Composited scrolling can precede input delivery and its scroll event.
        previousTop = scroll.scrollTop;
        void load();
      }
    };
    const onWheel = (event: WheelEvent) => {
      upwardInput = event.deltaY < 0;
      loadAtBoundary();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      upwardInput = ["ArrowUp", "PageUp", "Home"].includes(event.key);
      loadAtBoundary();
    };
    const onTouchStart = (event: TouchEvent) => { touchY = event.touches[0]?.clientY ?? 0; };
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches[0]?.clientY ?? touchY;
      upwardInput = nextY > touchY;
      touchY = nextY;
      loadAtBoundary();
    };
    const onScroll = () => {
      const top = scroll.scrollTop;
      if (top < previousTop && top <= 96) {
        void load();
      }
      previousTop = top;
    };
    const fillViewport = () => {
      if (filledViewport.current || pending.current) return;
      if (scroll.scrollHeight > scroll.clientHeight + 1) return;
      void load();
      // `load` marks itself pending before its first await, so this records only a read that started.
      if (pending.current) filledViewport.current = true;
    };
    const frame = requestAnimationFrame(fillViewport);
    const resize = new ResizeObserver(fillViewport);
    resize.observe(scroll);
    scroll.addEventListener("wheel", onWheel, { passive: true });
    scroll.addEventListener("keydown", onKeyDown);
    scroll.addEventListener("touchstart", onTouchStart, { passive: true });
    scroll.addEventListener("touchmove", onTouchMove, { passive: true });
    scroll.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
      scroll.removeEventListener("wheel", onWheel);
      scroll.removeEventListener("keydown", onKeyDown);
      scroll.removeEventListener("touchstart", onTouchStart);
      scroll.removeEventListener("touchmove", onTouchMove);
      scroll.removeEventListener("scroll", onScroll);
    };
  }, [load, onLoad, scrollRef]);

  if (failureMessage !== undefined) return <div className="sticky top-2 z-10 flex justify-center" aria-live="polite">
    <div className="flex items-center gap-2 rounded-full bg-background/90 px-3 py-1.5 text-caption text-muted-foreground">
      <span>{failureMessage}</span>
      <Button onClick={() => { void load(); }} size="sm" type="button" variant="outline">
        Try again
      </Button>
    </div>
  </div>;
  if (onLoad === undefined) return null;
  return <div className="relative flex justify-center text-caption text-muted-foreground" aria-live="polite">
    <span className="absolute">{loading === "older" ? "Loading earlier messages..." : null}</span>
  </div>;
}

/**
 * How far above its own row a turn's message is drawn. A message Eve made the
 * next turn can be drawn inside the earlier answer, while its row stays empty
 * below that answer; the navigator shows the bubble, not the empty row.
 */
function inlineTurnLead(scroll: HTMLElement, turnKey: string): number {
  const find = (attribute: string) => Array.from(scroll.querySelectorAll<HTMLElement>(`[${attribute}]`))
    .find(element => element.getAttribute(attribute) === turnKey) ?? null;
  const bubble = find("data-turn-id");
  const row = find("data-transcript-window-row");
  if (bubble === null || row === null || row.contains(bubble)) return 0;
  return Math.max(0, row.getBoundingClientRect().top - bubble.getBoundingClientRect().top);
}

/** A new prompt follows only when the reader was already at the newest turn. */
function PreserveReadingPosition({ sessionId, turnCount }: { sessionId: string; turnCount: number }) {
  const { isAtBottom, stopScroll } = useStickToBottomContext();
  const previous = useRef({ sessionId, turnCount });

  useLayoutEffect(() => {
    const prior = previous.current;
    previous.current = { sessionId, turnCount };
    if (prior.sessionId !== sessionId || turnCount <= prior.turnCount) return;
    if (!isAtBottom) {
      stopScroll();
    }
  }, [isAtBottom, sessionId, stopScroll, turnCount]);

  return null;
}

/**
 * Moves a chat that follows its newest line in the same frame the line grows.
 * Stick-to-bottom scrolls on the next animation frame, so each new line would
 * otherwise paint once below the fold before the view catches up; a reply
 * drawn a few words at a time grows a line every few hundred milliseconds.
 * A resize observer runs after layout and before paint, so both land together.
 */
function FollowNewestLine() {
  const { scrollRef, contentRef, state } = useStickToBottomContext();
  useLayoutEffect(() => {
    const content = contentRef?.current;
    const view = content?.ownerDocument.defaultView;
    if (!content || !view?.ResizeObserver || !view.MutationObserver || !(content instanceof view.Element)) return;
    const observer = new view.ResizeObserver(() => {
      const scroll = scrollRef.current;
      if (!scroll || !state.isAtBottom || state.escapedFromLock) return;
      // Leave a reader's selection where it is, as stick-to-bottom does.
      const selection = view.getSelection();
      if (selection !== null && !selection.isCollapsed && selection.rangeCount > 0
        && scroll.contains(selection.getRangeAt(0).commonAncestorContainer)) return;
      const target = state.calculatedTargetScrollTop;
      if (state.scrollTop < target) state.scrollTop = target;
    });
    observer.observe(content);
    // A windowed row grows a frame before its slot is measured again, so the
    // rows are watched too: the line overflowing its slot is followed at once.
    const rows = new Set<Element>();
    const watchRows = () => {
      for (const row of rows) if (!row.isConnected) { observer.unobserve(row); rows.delete(row); }
      for (const row of content.querySelectorAll("[data-transcript-window-row]")) {
        if (!rows.has(row)) { observer.observe(row); rows.add(row); }
      }
    };
    watchRows();
    const mutations = new view.MutationObserver(watchRows);
    mutations.observe(content, { childList: true, subtree: true });
    return () => { mutations.disconnect(); observer.disconnect(); };
  }, [contentRef, scrollRef, state]);
  return null;
}

/** Keeps each conversation at the place where this tab last left it. */
function TranscriptPosition({ sessionId, initialAtBottom, running }: { sessionId?: string; initialAtBottom?: boolean; running?: boolean }) {
  const { scrollRef, contentRef, scrollToBottom, stopScroll, state } = useStickToBottomContext();
  const initializedFor = useRef<{ sessionId?: string } | null>(null);
  const initialized = useRef(false);
  const pendingTarget = useRef<number | null>(null);
  const programmaticScrollTop = useRef<number | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);

  const applyTarget = useCallback((scroll: HTMLElement) => {
    if (pendingTarget.current === null) return;
    const target = pendingTarget.current;
    const max = Math.max(scroll.scrollHeight - scroll.clientHeight, 0);
    if (target <= max) {
      programmaticScrollTop.current = target;
      state.scrollTop = target;
      initialized.current = true;
      pendingTarget.current = null;
      observerRef.current?.disconnect();
      observerRef.current = null;
    } else if (scroll.scrollTop < max) {
      programmaticScrollTop.current = max;
      state.scrollTop = max;
    }
  }, [state]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    if (initializedFor.current !== null && initializedFor.current.sessionId === sessionId) return;
    initializedFor.current = { sessionId };
    initialized.current = false;
    pendingTarget.current = null;

    const remember = () => {
      if (programmaticScrollTop.current !== null) {
        const matchedProgrammatic =
          Math.abs(scroll.scrollTop - programmaticScrollTop.current) <= 1;
        if (!matchedProgrammatic && pendingTarget.current !== null) {
          pendingTarget.current = null;
          observerRef.current?.disconnect();
          observerRef.current = null;
          initialized.current = true;
        }
        programmaticScrollTop.current = null;
      } else if (pendingTarget.current !== null) {
        pendingTarget.current = null;
        observerRef.current?.disconnect();
        observerRef.current = null;
        initialized.current = true;
      }

      if (sessionId !== undefined && initialized.current) {
        writeTranscriptPosition(sessionId, scroll.scrollTop, state.isAtBottom);
      }
    };
    scroll.addEventListener("scroll", remember, { passive: true });

    if (sessionId === undefined) {
      if (initialAtBottom) {
        const max = Math.max(scroll.scrollHeight - scroll.clientHeight, 0);
        scroll.scrollTop = max;
        if (state) state.scrollTop = max;
      }
      return () => scroll.removeEventListener("scroll", remember);
    }

    const entry = running ? null : readTranscriptPosition(sessionId);
    const max = Math.max(scroll.scrollHeight - scroll.clientHeight, 0);

    if (entry === null || entry.isAtBottom || running) {
      // No saved position, or the reader was at the bottom, or turn is running. Put the viewport at
      // the bottom before the first paint and let stick-to-bottom keep it there
      // as the content finishes laying out.
      scroll.scrollTop = max;
      if (state) state.scrollTop = max;
      void Promise.resolve(scrollToBottom({ animation: "instant" })).then(() => {
        initialized.current = true;
      });
    } else {
      // Restore a genuine reading position. If the transcript is still growing,
      // track the saved offset as the scrollable height expands instead of
      // treating the temporary bottom as the reading target.
      stopScroll();
      pendingTarget.current = entry.position;
      applyTarget(scroll);

      const content = contentRef.current;
      if (content !== null && typeof ResizeObserver !== "undefined") {
        observerRef.current = new ResizeObserver(() => {
          const currentScroll = scrollRef.current;
          if (currentScroll) applyTarget(currentScroll);
        });
        observerRef.current.observe(content);
        return () => {
          scroll.removeEventListener("scroll", remember);
          observerRef.current?.disconnect();
          observerRef.current = null;
        };
      }
    }

    return () => scroll.removeEventListener("scroll", remember);
  }, [scrollRef, contentRef, scrollToBottom, sessionId, state, stopScroll, applyTarget, initialAtBottom]);

  return null;
}

interface AnswerSelection {
  text: string;
  style: CSSProperties;
}

function selectedAnswerContainer(): HTMLElement | null {
  const selected = window.getSelection();
  if (selected === null || selected.anchorNode === null || selected.focusNode === null) return null;
  const anchor = selectionElement(selected.anchorNode)?.closest<HTMLElement>("[data-answer-selection]") ?? null;
  const focus = selectionElement(selected.focusNode)?.closest<HTMLElement>("[data-answer-selection]") ?? null;
  return anchor !== null && anchor === focus ? anchor : null;
}

function selectionElement(node: Node): Element | null {
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

/** Reads a selection only when both ends belong to the same assistant answer. */
function readAnswerSelection(container: HTMLElement): AnswerSelection | null {
  const selected = window.getSelection();
  if (
    selected === null ||
    selected.isCollapsed ||
    selected.rangeCount === 0 ||
    selected.anchorNode === null ||
    selected.focusNode === null ||
    !container.contains(selected.anchorNode) ||
    !container.contains(selected.focusNode)
  ) {
    return null;
  }

  const text = selected.toString().trim();
  if (text.length === 0) return null;
  const rect = selected.getRangeAt(0).getBoundingClientRect();
  const below = rect.top < 64;
  return {
    text,
    style: {
      left: Math.min(Math.max(rect.left + rect.width / 2, 52), window.innerWidth - 52),
      top: below ? rect.bottom + 8 : rect.top - 8,
      transform: below ? "translate(-50%, 0)" : "translate(-50%, -100%)"
    }
  };
}

/** ChatGPT-style actions that appear next to text selected from an answer. */
function SelectionActions({
  selection,
  onAdd
}: {
  selection: AnswerSelection;
  onAdd: () => void;
}) {
  return (
    <div
      aria-label="Selected text actions"
      className="fixed z-50 flex items-center overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-[var(--puffle-shadow)]"
      role="toolbar"
      style={selection.style}
    >
      <button
        aria-label="Ask Puffle"
        className="border-border border-r px-3 py-1.5 text-page-subtitle transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        onClick={onAdd}
        onPointerDown={(event) => event.preventDefault()}
        type="button"
    >
        Ask Puffle
      </button>
    </div>
  );
}

/**
 * A transcript overview that stays spatially quiet while making long chats
 * random-access. Each mark points to the prompt that began a turn, and the
 * active mark follows the prompt nearest the reader's position. Pointing at a
 * mark draws it out and previews that one turn beside it.
 */
function TurnNavigator({
  origin,
  replies,
  turns
}: {
  origin: ChatOrigin | undefined;
  replies: ReadonlyMap<string, string>;
  turns: readonly EveMessage[];
}) {
  const { scrollRef, stopScroll } = useStickToBottomContext();
  const windowed = useTranscriptWindow();
  const [activeTurn, setActiveTurn] = useState(0);
  const [selectedTurn, setSelectedTurn] = useState<number | null>(null);
  const [hoveredTurn, setHoveredTurn] = useState<number | null>(null);
  const [focusedTurn, setFocusedTurn] = useState<number | null>(null);
  const navigatorId = useId();
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const pointerPressing = useRef(false);
  const activeTurnRef = useRef(activeTurn);
  const selectedTurnRef = useRef(selectedTurn);
  const turnCount = turns.length;
  const turnSetKey = JSON.stringify(turns.map((turn) => turn.id));
  const currentTurn = Math.min(selectedTurn ?? activeTurn, Math.max(0, turns.length - 1));
  const labels = useMemo(
    () => turns.map((turn, index) => turnLabel(turn, index, origin)),
    [origin, turns]
  );
  const compactIndexes = useMemo(
    () => compactTurnIndexes(turns.length, currentTurn),
    [currentTurn, turns.length]
  );
  // Both are kept as turn positions, so a transcript that loses turns while
  // one is held must not point past its end.
  const heldTurn = hoveredTurn ?? focusedTurn;
  const pointedTurn = heldTurn === null ? null : Math.min(heldTurn, Math.max(0, turnCount - 1));
  const pointedSlot = pointedTurn === null ? null : nearestTurnSlot(compactIndexes, pointedTurn);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll || turns.length < 2) return;

    const updateActiveTurn = () => {
      const anchors = scroll.querySelectorAll<HTMLElement>("[data-turn-id]");
      const readingLine = scroll.scrollTop + Math.min(scroll.clientHeight * 0.25, 160);
      let nextActive = windowed?.current?.activeTurn(readingLine) ?? activeTurnAt(anchors, readingLine);

      if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 24) {
        nextActive = turnCount - 1;
      }
      const previousActive = activeTurnRef.current;
      if (previousActive !== nextActive) {
        activeTurnRef.current = nextActive;
        setActiveTurn(nextActive);
      }
      if (selectedTurnRef.current === nextActive) {
        selectedTurnRef.current = null;
        setSelectedTurn(null);
      }
    };

    updateActiveTurn();
    scroll.addEventListener("scroll", updateActiveTurn, { passive: true });
    return () => {
      scroll.removeEventListener("scroll", updateActiveTurn);
    };
  }, [scrollRef, turnCount, turnSetKey, windowed]);

  if (turns.length < 2) return null;

  const visit = (turnId: string, index: number) => {
    const lead = scrollRef.current ? inlineTurnLead(scrollRef.current, turnId) : 0;
    if (windowed?.current?.visit(turnId, lead)) {
      selectedTurnRef.current = index;
      setSelectedTurn(index);
      // An earlier answer outside the rendered window draws its bubble only
      // once the visit brings it near; measure it then and show it.
      if (lead === 0) requestAnimationFrame(() => requestAnimationFrame(() => {
        const settled = scrollRef.current ? inlineTurnLead(scrollRef.current, turnId) : 0;
        if (settled > 0) windowed.current?.visit(turnId, settled);
      }));
      return;
    }
    const scroll = scrollRef.current;
    const anchor = scroll ? turnAnchor(scroll, turnId) : null;
    if (!scroll || anchor === null) return;

    selectedTurnRef.current = index;
    setSelectedTurn(index);
    stopScroll();
    const scrollRect = scroll.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    scroll.scrollTo({
      behavior: "smooth",
      top: scroll.scrollTop + anchorRect.top - scrollRect.top - 24
    });
  };

  // The rail scrubs across every turn, not only the ones with a mark, so a
  // long chat stays fully reachable from the pointer and from arrow keys.
  const scrub = (event: ReactPointerEvent<HTMLDivElement>) => {
    const last = lastPointer.current;
    lastPointer.current = { x: event.clientX, y: event.clientY };
    // On its way to the open card, or over it, the pointer keeps that card. A
    // clearly sideways move counts as heading there; anything steeper scrubs.
    if (overPreview(event)) return;
    if (hoveredTurn !== null && last !== null) {
      const towardCard = last.x - event.clientX;
      if (towardCard > 0 && towardCard >= 2 * Math.abs(event.clientY - last.y)) return;
    }
    pointAt(event);
  };

  const pointAt = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rail = event.currentTarget.getBoundingClientRect();
    if (rail.height <= 0) return;
    const position = Math.min(Math.max((event.clientY - rail.top) / rail.height, 0), 1);
    setHoveredTurn(Math.min(turnCount - 1, Math.floor(position * turnCount)));
  };

  const step = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const from = Math.min(focusedTurn ?? currentTurn, turnCount - 1);
    const next = Math.min(Math.max(from + (event.key === "ArrowDown" ? 1 : -1), 0), turnCount - 1);
    // The latest input owns the preview: a key press outranks a resting pointer
    // until the pointer moves again.
    setHoveredTurn(null);
    setFocusedTurn(next);
    event.currentTarget
      .querySelectorAll<HTMLButtonElement>("button")
      .item(nearestTurnSlot(compactIndexes, next))
      ?.focus();
  };

  return (
    <nav
      aria-label="Conversation turns"
      className="pointer-events-none absolute inset-y-4 right-3 hidden flex-col items-end justify-center min-[900px]:flex"
    >
      <div
        className="pointer-events-auto relative z-30 flex max-h-[70vh] flex-col justify-center"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTurn(null);
        }}
        onKeyDown={step}
        onPointerDown={(event) => {
          // A press moves focus within this same task, so the flag only has to
          // outlive it; it never waits on a release that may happen elsewhere.
          pointerPressing.current = true;
          window.setTimeout(() => { pointerPressing.current = false; }, 0);
          setFocusedTurn(null);
          // Pressing a mark previews the turn under the pointer before the
          // click visits it, so the card, the mark and the visit all agree.
          if (!overPreview(event)) pointAt(event);
        }}
        onPointerLeave={() => {
          lastPointer.current = null;
          setHoveredTurn(null);
        }}
        onPointerMove={scrub}
    >
        {compactIndexes.map((index, slot) => {
          const turn = turns[index]!;
          const current = index === currentTurn;
          const pointed = slot === pointedSlot;
          const shown = pointed && pointedTurn !== null ? pointedTurn : index;
          const shownTurn = turns[shown]!;
          const reply = pointed ? replies.get(transcriptMessageKey(shownTurn)) ?? "" : "";
          return (
            <button
              aria-current={current ? "step" : undefined}
              aria-describedby={reply.length > 0 ? `${navigatorId}-reply` : undefined}
              aria-label={labels[shown]}
              className="relative flex h-2 w-9 shrink-0 items-center justify-end"
              key={transcriptMessageKey(turn)}
              onClick={() => {
                const target = pointedTurn ?? index;
                visit(transcriptMessageKey(turns[target]!), target);
              }}
              onFocus={() => {
                // Only keyboard focus holds a preview open; a click's focus
                // must not leave the card behind once the pointer has gone.
                if (pointerPressing.current) return;
                setHoveredTurn(null);
                setFocusedTurn((focused) =>
                  focused !== null && nearestTurnSlot(compactIndexes, focused) === slot ? focused : index
                );
              }}
              type="button"
            >
              {pointed && (
                <TurnPreviewCard
                  prompt={turnPreview(shownTurn, origin)}
                  reply={reply}
                  replyId={`${navigatorId}-reply`}
                  testId={`turn-preview-${transcriptMessageKey(shownTurn)}`}
                />
              )}
              <span
                aria-hidden
                className={cn(
                  "h-0.5 rounded-full transition-[width,background-color] duration-150 ease-out",
                  current || pointed
                    ? "bg-foreground"
                    : pointedSlot === null
                      ? "bg-muted-foreground/45"
                      : "bg-muted-foreground/70"
                )}
                data-current={current}
                data-testid="turn-mark"
                style={{ width: turnMarkWidth(slot, pointedSlot) }}
              />
            </button>
          );
        })}
      </div>
    </nav>
  );
}

/** Finds the last prompt above the reading line without scanning every turn. */
function activeTurnAt(anchors: NodeListOf<HTMLElement>, readingLine: number): number {
  let low = 0;
  let high = anchors.length - 1;
  let active = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const anchor = anchors.item(middle);
    if (anchor !== null && anchor.offsetTop <= readingLine) {
      active = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return active;
}

const COMPACT_TURN_MARK_LIMIT = 32;
const TURN_MARK_REST_WIDTH = 16;
const TURN_MARK_PEAK_WIDTH = 32;
/** How much of the peak growth each mark keeps by its distance from the pointed one. */
const TURN_MARK_FALLOFF = [1, 0.55, 0.25] as const;

/** Magnifies the rail around the pointed mark, like a dock, and rests evenly otherwise. */
function turnMarkWidth(slot: number, pointedSlot: number | null): number {
  if (pointedSlot === null) return TURN_MARK_REST_WIDTH;
  const growth = TURN_MARK_FALLOFF[Math.abs(slot - pointedSlot)] ?? 0;
  return TURN_MARK_REST_WIDTH + (TURN_MARK_PEAK_WIDTH - TURN_MARK_REST_WIDTH) * growth;
}

/** Keeps the quiet rail legible while scrubbing along it still reaches every turn. */
function compactTurnIndexes(turnCount: number, currentTurn: number): readonly number[] {
  if (turnCount <= COMPACT_TURN_MARK_LIMIT) return Array.from({ length: turnCount }, (_, index) => index);

  const indexes = Array.from({ length: COMPACT_TURN_MARK_LIMIT }, (_, slot) =>
    Math.round(slot * (turnCount - 1) / (COMPACT_TURN_MARK_LIMIT - 1))
  );
  if (indexes.includes(currentTurn)) return indexes;

  let nearestSlot = 1;
  for (let slot = 2; slot < indexes.length - 1; slot += 1) {
    if (Math.abs(indexes[slot]! - currentTurn) < Math.abs(indexes[nearestSlot]! - currentTurn)) nearestSlot = slot;
  }
  indexes[nearestSlot] = currentTurn;
  return indexes.sort((left, right) => left - right);
}

/** The rail mark that stands for a turn: its own, or the closest one when it has none. */
function nearestTurnSlot(compactIndexes: readonly number[], turn: number): number {
  let nearest = 0;
  for (let slot = 1; slot < compactIndexes.length; slot += 1) {
    if (Math.abs(compactIndexes[slot]! - turn) < Math.abs(compactIndexes[nearest]! - turn)) nearest = slot;
  }
  return nearest;
}

function overPreview(event: ReactPointerEvent): boolean {
  return Boolean((event.target as Element).closest?.("[data-turn-preview]"));
}

function turnAnchor(scroll: HTMLElement, turnId: string): HTMLElement | null {
  for (const anchor of scroll.querySelectorAll<HTMLElement>("[data-turn-id]")) {
    if (anchor.dataset.turnId === turnId) return anchor;
  }
  return null;
}

/**
 * One description of an automation turn for both its bubble and the navigator:
 * what happened, how it started, and when. A retry ran later than the trigger
 * it repeats, so it carries no stale trigger date. A scheduled run that stood
 * in for later due times says it ran late, beside the time it was due.
 */
function automationRunText(prompt: AutomationPrompt, withDate = true): string {
  const when = (withDate || prompt.late) && !prompt.repair && prompt.occurredAt ? ` · ${prompt.late ? "due " : ""}${dateLabel(prompt.occurredAt)}${prompt.late ? ", ran late; later scheduled occurrences were skipped" : ""}` : "";
  return `${prompt.repair ? "Retry: " : ""}Run triggered by ${automationTriggerPhrase(prompt.source)}${when}`;
}

function turnLabel(turn: EveMessage, index: number, origin: ChatOrigin | undefined): string {
  const prompt = turnPreview(turn, origin);
  return prompt.length > 0 ? `Turn ${index + 1}: ${prompt.slice(0, 80)}` : `Turn ${index + 1}`;
}

function turnPreview(turn: EveMessage, origin: ChatOrigin | undefined): string {
  const automation = readAutomationPrompt(messageText(turn));
  if (automation) return automationRunText(automation);
  const prompt = agentAuthoringDisplayText(channelMessageText(messageText(turn), origin)).replace(/\s+/g, " ").trim();
  return prompt.length > 0 ? prompt.slice(0, 120) : "Untitled turn";
}

/** The first answer each prompt received, as a short plain-text excerpt keyed by the prompt. */
function turnReplyTexts(messages: readonly EveMessage[]): ReadonlyMap<string, string> {
  const replies = new Map<string, string>();
  const promptsByTurn = new Map(messages.flatMap(message =>
    message.role === "user" && message.metadata?.turnId !== undefined
      ? [[activityTurnKey(message), transcriptMessageKey(message)] as const]
      : []));
  let prompt: string | undefined;
  for (const message of messages) {
    if (message.role === "user") {
      prompt = transcriptMessageKey(message);
      continue;
    }
    const owner = message.metadata?.turnId === undefined ? prompt : promptsByTurn.get(activityTurnKey(message));
    if (owner === undefined || replies.has(owner)) continue;
    const excerpt = replyExcerpt(messageText(message));
    if (excerpt.length > 0) replies.set(owner, excerpt);
  }
  return replies;
}

/**
 * One turn at a glance beside its rail mark: the prompt, then how it was
 * answered. It stays centered on the mark but never past the reading area,
 * and a transparent bridge joins it to the rail so the pointer can reach it.
 */
function TurnPreviewCard({
  prompt,
  reply,
  replyId,
  testId
}: {
  prompt: string;
  reply: string;
  replyId: string;
  testId: string;
}) {
  const card = useRef<HTMLSpanElement>(null);
  // Placed in whole pixels before it is painted. A half-pixel offset (from
  // centring with a percentage translate) draws the text blurred and then
  // snaps it once the fade ends, which reads as the lines jumping.
  useLayoutEffect(() => {
    const element = card.current;
    const bounds = element?.closest("nav")?.getBoundingClientRect();
    if (!element || !bounds) return;
    const centred = -Math.round(element.offsetHeight / 2);
    element.style.marginRight = "";
    element.style.marginTop = `${centred}px`;
    const box = element.getBoundingClientRect();
    const shift = Math.max(bounds.top - box.top, 0) + Math.min(bounds.bottom - box.bottom, 0);
    const top = box.top + shift;
    element.style.marginTop = `${centred + shift + Math.round(top) - top}px`;
    element.style.marginRight = `${box.left - Math.round(box.left)}px`;
  }, [prompt, reply]);

  return (
    <span
      ref={card}
      className="absolute top-1/2 right-full z-20 block w-82 max-w-[calc(100vw-3.5rem)] cursor-pointer pr-2"
      data-turn-preview
    >
      <span
        // Opacity only: the shared enter animation also animates a transform,
        // which repaints the text when it finishes.
        className="block transition-opacity duration-150 starting:opacity-0 rounded-xl border border-border bg-popover px-3.5 py-3 text-left text-popover-foreground shadow-[var(--puffle-shadow)]"
        data-testid={testId}
    >
        <span className="block truncate font-medium text-body text-puffle">{prompt}</span>
        {reply.length > 0 && <span className="mt-1 line-clamp-3 text-body text-puffle-muted" id={replyId}>{reply}</span>}
      </span>
    </span>
  );
}

function AutomationRunPosition({ at, messageCount, messageKey }: { at: string; messageCount: number; messageKey?: string }) {
  const { scrollRef, stopScroll } = useStickToBottomContext();
  const windowed = useTranscriptWindow();
  const visited = useRef<string | null>(null);
  useEffect(() => {
    const scroll = scrollRef.current;
    if (messageKey !== undefined && windowed?.current) {
      const position = `${at}:${messageKey}`;
      if (visited.current !== position && windowed.current.visit(messageKey)) visited.current = position;
      return;
    }
    const anchor = scroll ? [...scroll.querySelectorAll<HTMLElement>("[data-automation-run-at]")]
      .findLast(node => node.dataset.automationRunAt === at) : undefined;
    if (!scroll || !anchor) return;
    const position = `${at}:${anchor.dataset.messageId ?? ""}`;
    if (visited.current === position) return;
    const frame = requestAnimationFrame(() => {
      stopScroll();
      scroll.scrollTo({ top: scroll.scrollTop + anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24 });
      visited.current = position;
    });
    return () => cancelAnimationFrame(frame);
  }, [at, messageCount, messageKey, scrollRef, stopScroll, windowed]);
  return null;
}

/**
 * Whether a message draws anything at all. A turn that has only opened a part
 * it cannot show yet, such as a reasoning summary that is still blank, has
 * nothing to put in the transcript, and a row holding an empty bubble beside
 * Puffle's mark reads as a second, stalled answer next to the "Thinking..."
 * that is already covering the wait.
 */
function lastIndexOfRole(messages: readonly EveMessage[], role: EveMessage["role"]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === role) return index;
  }
  return -1;
}

function drawn(message: EveMessage, sentPast = false, questionsGone = false): boolean {
  if (message.metadata?.status === "failed") return true;

  return message.parts.some((part) => {
    if (part.type === "text" || part.type === "reasoning") return (part.text?.trim()?.length ?? 0) > 0;
    if (part.type === "file") return true;
    if (part.type === "authorization") return true;
    if (part.type === "interaction") return true;
    if (part.type === "dynamic-tool") {
      const metadata = part.toolMetadata?.eve;
      return metadata?.inputRequest?.kind !== "question"
        || metadata.inputResponse !== undefined
        || metadata.inputSubmitted === true
        || inputRequestSkipped(part, sentPast)
        || inputRequestExpired(part, questionsGone);
    }
    return false;
  });
}

/**
 * Whether the bubble itself has anything to render: a line of text, a file,
 * or the failed-to-send mark. An assistant row holding only tool calls or an
 * authorization part renders nothing inside its own bubble - those parts live
 * in the turn's work box or nowhere at all - so counting them draws an empty
 * bubble beside Puffle's mark.
 */
function bubbleVisible(message: EveMessage, sentPast = false, questionsGone = false): boolean {
  if (message.role !== "assistant") return drawn(message, sentPast, questionsGone);
  if (message.metadata?.status === "failed") return true;
  return message.parts.some((part) => {
    if (part.type === "text") return (part.text?.trim()?.length ?? 0) > 0;
    return part.type === "file" || part.type === "interaction";
  });
}

function retryMessage(message: EveMessage): { readonly id: string; readonly attachments: readonly ComposerAttachment[]; readonly text: string } {
  return {
    id: message.id,
    text: messageText(message),
    attachments: message.parts.flatMap((part) =>
      part.type === "file" && part.url !== undefined
        ? [{ filename: part.filename, mediaType: part.mediaType, url: part.url }]
        : []
    )
  };
}

/**
 * Whether a message ends up saying something, which is what lets its activity
 * be dropped: a turn that only called tools and then stopped has nothing else
 * to show, and hiding its lines would leave an empty bubble.
 */
function answers(message: EveMessage): boolean {
  return message.parts.some((part) => part.type === "text" && (part.text?.trim()?.length ?? 0) > 0);
}

/** Whether a message is already showing that the turn is working. */
function occupied(message: EveMessage | undefined): boolean {
  if (message === undefined || message.role !== "assistant") return false;

  return message.parts.some((part) => {
    if (part.type === "text") return (part.text?.trim()?.length ?? 0) > 0;
    if (part.type === "reasoning") return false;
    if (part.type === "dynamic-tool") {
      return part.state === "input-streaming" ||
        part.state === "input-available" ||
        (part.state === "output-available" && part.partial === true);
    }
    return false;
  });
}

type ToolPart = Extract<EveMessagePart, { type: "dynamic-tool" }>;
type TracePart = Extract<EveMessagePart, { type: "dynamic-tool" | "reasoning" | "text" }>;
type CollectedTracePart = { messageIndex: number; partIndex: number; part: TracePart };

function isBackgroundAgentPart(part: TracePart): part is ToolPart {
  return part.type === "dynamic-tool" && isSubagentTool(part.toolName)
    && part.state === "output-available" && isWorkingAgentReceipt(part.output);
}

function activityMessageKey(message: EveMessage): string {
  return JSON.stringify([transcriptMessageKey(message), message.id]);
}

/**
 * How one turn got to its answer, in the order it called tools. Raw model
 * reasoning stays out of the UI. A settled turn keeps its tool activity
 * the whole of it behind the single row that says how long it took. Splitting
 * them would leave a turn that thought and then called tools showing two closed
 * rows above one answer, each with its own mark, which reads as two turns.
 */
function activityTurnKey(message: EveMessage): string {
  const session = transcriptMessageSessionId(message);
  const sequence = transcriptMessageSequence(message);
  if (session !== undefined && sequence !== undefined) return `turn:${JSON.stringify([session, sequence])}`;
  return message.metadata?.turnId ? `turn:${message.metadata.turnId}` : `message:${message.id}`;
}

/** The last text an automation turn wrote, which is the result it settled on. */
function automationResultParts(messages: readonly EveMessage[], prompts: ReadonlyMap<string, unknown>) {
  const results = new Map<string, { messageId: string; partIndex: number }>();
  for (const message of messages) {
    const key = activityTurnKey(message);
    if (message.role !== "assistant" || !prompts.has(key)) continue;
    message.parts.forEach((part, partIndex) => {
      if (part.type === "text" && part.text.trim()) results.set(key, { messageId: message.id, partIndex });
    });
  }
  return results;
}

function collectTurnActivity(messages: readonly EveMessage[], automationWorkNotes: WeakSet<EveMessagePart>) {
  // Public messages remain public. Only tools and explicitly projected
  // automation work notes belong in the work disclosure.
  const turns = new Map<string, { owner: string; parts: CollectedTracePart[] }>();
  messages.forEach((message, messageIndex) => {
    if (message.role !== "assistant") return;
    const parts = message.parts.flatMap((part, partIndex): CollectedTracePart[] => {
      return part.type === "dynamic-tool" || (part.type === "reasoning" && automationWorkNotes.has(part)) && part.text.trim().length > 0
        ? [{ messageIndex, partIndex, part }]
        : [];
    });
    const key = activityTurnKey(message);
    if (!parts.length && !turns.has(key)) return;
    const turn = turns.get(key) ?? { owner: activityMessageKey(message), parts: [] };
    if (message.parts.some(part => part.type === "text" && part.text.trim().length > 0)) turn.owner = activityMessageKey(message);
    for (const entry of parts) {
      const current = entry.part;
      const existing = current.type === "dynamic-tool" ? turn.parts.findIndex(previous =>
        previous.part.type === "dynamic-tool" && previous.part.toolCallId === current.toolCallId
      ) : -1;
      if (existing < 0) turn.parts.push(entry);
      else turn.parts[existing] = entry;
    }
    turns.set(key, turn);
  });
  return turns;
}

/** The step Puffle is on right now; between steps, like Devin, the status line goes back to a verb. */
function liveStepLabel(parts: readonly TracePart[], sessionId: string | undefined): string | undefined {
  const latest = parts.findLast(part => part.type === "dynamic-tool");
  if (latest?.type === "dynamic-tool" && ((latest.state === "output-available" && latest.partial !== true) || latest.state === "output-error")) return undefined;
  return currentActivityLabel(parts, sessionId);
}

function currentActivityLabel(parts: readonly TracePart[], sessionId: string | undefined): string | undefined {
  const latest = parts.findLast(part => part.type === "dynamic-tool");
  if (latest?.type !== "dynamic-tool") return undefined;
  // Once the connection is behind it, the turn reads as what it does next.
  return isConnectionPart(latest) || connectionKeyRequest(latest) !== null
    ? connectionProgressLabel(parts, sessionId)
    : activityLabel(latest.toolName, latest.input, latest.state === "output-available" ? latest.output : undefined);
}

/** Keep the current control for each service and account scope.
 * Explicit additional accounts keep their own identity. */
function connectionProgressLabel(parts: readonly TracePart[], sessionId: string | undefined): string | undefined {
  const first = parts.find(part => part.type === "dynamic-tool" && (isConnectionPart(part) || connectionKeyRequest(part)));
  if (!first || first.type !== "dynamic-tool") return;
  const input = first.input as { integration?: string } | undefined;
  const output = first.state === "output-available" ? first.output as { service?: string } | undefined : undefined;
  const service = output?.service ?? input?.integration;
  return service && /^[a-z0-9_-]{1,64}$/i.test(service) ? `Connecting to ${connectionServiceName(service, sessionId)}` : "Preparing your connection";
}

type ConnectionAction = { part: ToolPart; source: ToolPart };

/** Accounts a run reached the provider with, as `service:accountId`. Schema lookups and code are not proof. */
function runAccounts(input: unknown): string[] {
  const data = input as { connection?: unknown; arguments?: unknown; operations?: unknown; connections?: unknown } | undefined;
  const live = (Array.isArray(data?.operations) ? data.operations as { connection?: unknown; arguments?: unknown }[] : [data ?? {}])
    .flatMap(operation => typeof operation.connection === "string" && typeof operation.arguments === "object" && operation.arguments !== null
      ? [operation.connection] : []);
  const used = typeof data?.connections === "string" ? data.connections.split(",") : live;
  return used.flatMap(connection => {
    const dot = connection.indexOf(".");
    return dot > 0 ? [`${connection.slice(0, dot)}:${connection.slice(dot + 1)}`] : [];
  });
}

function connectionActions(parts: readonly TracePart[], running: boolean): ConnectionAction[] {
  const selected = new Map<string, ConnectionAction>();
  for (const part of parts) {
    if (part.type !== "dynamic-tool") continue;
    const recovery = part.toolName === "run" && part.state === "output-available" && part.partial !== true
      ? connectionRecoveryDisplays(part.output) : [];
    if (recovery.length > 0 && part.state === "output-available") {
      for (const target of recovery) {
        const key = `recover:${target.service}:${target.scope}:${target.accountId ?? ""}`;
        // Keep the first control so a later failed read cannot reset its sign-in.
        if (selected.has(key)) continue;
        selected.set(key, { source: part, part: { ...part,
          toolCallId: `${part.toolCallId}:${key}`, output: { connectionRecovery: target } } });
      }
      continue;
    }
    // A later call that worked on the same account means that account is fine again.
    if (part.toolName === "run" && part.state === "output-available" && part.partial !== true
      && (part.output as { failed?: unknown } | undefined)?.failed !== true
      && (part.output as { ok?: unknown } | undefined)?.ok !== false) {
      for (const account of runAccounts(part.input)) {
        const [service, accountId] = [account.slice(0, account.indexOf(":")), account.slice(account.indexOf(":") + 1)];
        for (const key of selected.keys()) if (key.startsWith(`recover:${service}:`) && key.endsWith(`:${accountId}`)) selected.delete(key);
      }
    }
    const automationReceipt = part.state === "output-available" && part.partial !== true
      ? readAgentCreationReceipt(part.toolName, part.output)
      : null;
    const request = connectionKeyRequest(part);
    const secretRequest = secretRequestOf(part);
    if (automationReceipt !== null) {
      // One card per agent: a correction re-emits the same agent's receipt, and
      // keying on the call id would show the same card twice.
      selected.set(`automation-receipt:${automationReceipt.agent.id}`, { part, source: part });
    } else if (secretRequest !== null) {
      // The person has to act on it, so it sits outside the collapsed work.
      selected.set(`secret:${secretRequest.request}`, { part, source: part });
    } else if (request || isConnectionPart(part)) {
      const input = part.input as { integration?: string; scope?: string; purpose?: string; newAccount?: boolean; accountId?: string } | undefined;
      const output = part.state === "output-available" ? part.output as { service?: string; scope?: string; purpose?: string; ok?: boolean; status?: string } | undefined : undefined;
      // A result with no usable action cannot replace an existing sign-in or form.
      if (!request && (part.state === "output-error" || part.state === "output-available" && part.partial !== true
        && (output?.ok !== true || !["sign_in", "needs_oauth_app", "connected"].includes(output.status ?? "")))) continue;
      const key = `connect:${request?.integration ?? output?.service ?? input?.integration ?? part.toolCallId}:${output?.scope ?? input?.scope ?? "personal"}:${output?.purpose ?? input?.purpose ?? "tools"}:${input?.accountId ?? ""}:${input?.newAccount ? part.toolCallId : "default"}`;
      const previous = selected.get(key)?.part;
      // A repeated refusal must not remove the form the person still needs.
      const previousOutput = previous?.state === "output-available" ? previous.output as { status?: string } | undefined : undefined;
      const hasPendingAction = previous && (connectionKeyRequest(previous) || previousOutput?.status === "sign_in");
      if (!(hasPendingAction && output?.ok === false)) selected.set(key, { part, source: part });
    } else if (part.toolMetadata?.eve?.inputRequest?.kind === "tool-approval"
      || (pendingInputRequest(part) && part.toolMetadata?.eve?.inputRequest?.kind !== "question")) {
      selected.set(`input:${part.toolCallId}`, { part, source: part });
    } else if (part.toolMetadata?.eve?.inputRequest?.kind === "question") {
      selected.set(`question:${part.toolCallId}`, { part, source: part });
    }
  }
  return [...selected.values()].filter(({ part }) => {
    if (part.toolName === "run" && part.state === "output-available" && connectionRecoveryDisplays(part.output).length > 0) return true;
    if (!isConnectionPart(part)) return true;
    const output = part.state === "output-available" ? part.output as { ok?: boolean; status?: string } | undefined : undefined;
    // Recovery is work, not an action for the person. Show real sign-in/key
    // controls when ready; keep rejected attempts in the expandable details.
    if (output?.ok === false || part.state === "output-error") return false;
    return !running || output?.status === "sign_in" || output?.status === "connected" || connectionKeyRequest(part) !== null;
  });
}

function pendingInputRequest(part: ToolPart): boolean {
  return (part.state === "approval-requested" || part.state === "approval-responded") &&
    part.toolMetadata?.eve?.inputRequest !== undefined;
}

type AutomationSetupRequirement = {
  messageIndex: number;
  partIndex: number;
  part: ToolPart;
};

function automationSetupRequirementsByMessage(
  messages: readonly EveMessage[]
): ReadonlyMap<number, readonly AutomationSetupRequirement[]> {
  const turns = new Map<string, {
    automationAuthoring: boolean;
    requirements: AutomationSetupRequirement[];
  }>();

  messages.forEach((message, messageIndex) => {
    const turn = message.metadata?.turnId === undefined
      ? `message:${messageIndex}`
      : `turn:${message.metadata.turnId}`;
    const group = turns.get(turn) ?? { automationAuthoring: false, requirements: [] };
    message.parts.forEach((part, partIndex) => {
      if (part.type !== "dynamic-tool") return;
      if (part.toolName === "workspace") {
        const input = typeof part.input === "object" && part.input !== null
          ? part.input as Record<string, unknown>
          : undefined;
        const output = part.state === "output-available" && typeof part.output === "object" && part.output !== null
          ? part.output as Record<string, unknown>
          : undefined;
        if ((input?.action === "info" && (input.section === "agents" || input.section === "automations")
          && (input.intent === "agent_authoring" || input.intent === "automation_authoring"))
          || ((output?.section === "agents" || output?.section === "automations")
            && (output?.intent === "agent_authoring" || output?.intent === "automation_authoring"))) {
          group.automationAuthoring = true;
        }
      }
      if (isConnectionPart(part)
        || (pendingInputRequest(part) && part.toolMetadata?.eve?.inputRequest?.kind === "tool-approval")) {
        group.requirements.push({ messageIndex, partIndex, part });
      }
    });
    turns.set(turn, group);
  });

  const byMessage = new Map<number, readonly AutomationSetupRequirement[]>();
  for (const group of turns.values()) {
    if (!group.automationAuthoring || group.requirements.length === 0) continue;
    for (const requirement of group.requirements) byMessage.set(requirement.messageIndex, group.requirements);
  }
  return byMessage;
}

/**
 * What one call is, in the terms the activity line renders. A call with no
 * output yet is only working while the turn is. If steering ends that turn,
 * the unfinished call remains neutral. A failed call sometimes carries no
 * message at all, and a line that says a call failed and then trails off is
 * worse than one that admits it.
 */
function activity(part: ToolPart, running = false): ActivityProps {
  const pending = part.state === "input-streaming" ||
    part.state === "input-available" ||
    (part.state === "output-available" && part.partial === true);
  if (pending && running) {
    return {
      timing: activityTiming(part),
      input: part.input,
      output: part.state === "output-available" ? part.output : undefined,
      state: "running",
      toolName: part.toolName,
      callId: part.toolCallId
    };
  }
  // Use authored public copy for connection failures, including compact history
  // without tool inputs. Provider exceptions and model guidance stay out of chat.
  // A service missing from the catalog starts Puffle's own discovery; that is
  // the next step of connecting, not a failure.
  const connectionProblem = !pending && isConnectionPart(part)
    && !(part.state === "output-available" && connectionDiscoveryStep(part.output) !== undefined)
    ? connectionProblemDisplay(part.state === "output-error" ? { ok: false } : part.output)
    : undefined;
  const errorText = connectionProblem?.message ?? (
    part.state === "output-error"
      ? part.toolName === "goal" ? "Goal controls are unavailable for this request." : (part.errorText?.trim() ?? "") || "it did not say why"
      : undefined);
  return {
    errorText,
    interrupted: pending,
    timing: activityTiming(part),
    input: part.input,
    output: !pending && part.state === "output-available" ? part.output : undefined,
    state: errorText === undefined ? "done" : "failed",
    toolName: part.toolName,
    callId: part.toolCallId
  };
}

function groupableActivity(part: EveMessagePart | undefined, running: boolean) {
  if (part?.type !== "dynamic-tool" || pendingInputRequest(part) || connectionKeyRequest(part) !== null
    || secretRequestOf(part) !== null || turnMedia(part) !== undefined) return undefined;
  // Each hand-off has its own work to show underneath it, so two in a row are
  // not one line with a count.
  if (part.toolName === "run" || isSubagentTool(part.toolName) || isConnectionPart(part)) return undefined;
  const rendered = activity(part, running);
  if (rendered.state === "failed") return undefined;
  // An active browser operation stays visible, even beside identical settled calls.
  if (part.toolName === "browser" && (rendered.state === "running" || browserActivityStatus(part.toolName, rendered.output) !== undefined)) return undefined;
  return { key: JSON.stringify([activityLabel(rendered.toolName, rendered.input, rendered.output), activityDetail(rendered.toolName, rendered.input, rendered.output)]), rendered };
}

/** A repeated run at this index, null when an earlier row already represents it. */
function activityGroupAt(parts: readonly EveMessagePart[], index: number, running: boolean): [ActivityProps, ...ActivityProps[]] | null | undefined {
  const first = groupableActivity(parts[index], running);
  if (first === undefined) return undefined;

  let previous = index - 1;
  while (parts[previous]?.type === "step-start") previous -= 1;
  if (groupableActivity(parts[previous], running)?.key === first.key) return null;

  const activities: ActivityProps[] = [first.rendered];
  for (let cursor = index + 1; cursor < parts.length; cursor += 1) {
    if (parts[cursor]?.type === "step-start") continue;
    const next = groupableActivity(parts[cursor], running);
    if (next?.key !== first.key) break;
    activities.push(next.rendered);
  }
  return activities.length > 1 ? activities as [ActivityProps, ...ActivityProps[]] : undefined;
}

function ActivityGroup({ activities }: { activities: readonly [ActivityProps, ...ActivityProps[]] }) {
  const label = activityLabel(activities[0].toolName, activities[0].input, activities[0].output);
  const summary = `${label} · ${activities.length} calls`;

  return (
    <Collapsible className="not-prose">
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-page-subtitle">
        <span className="text-muted-foreground">{summary}</span>
        <ChevronDownIcon className="size-3.5 text-muted-foreground/70 transition group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden">
        <div aria-label={summary} className="mt-1.5 flex max-h-64 flex-col gap-1 overflow-y-auto border-border border-l pl-3">
          {activities.map((item, index) => <Activity {...item} key={index} />)}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * The visual one step produced, unless it is already up with the answer at full
 * size: the same screen twice on one page is not twice the evidence.
 */
function stepMedia(part: ToolPart, shown: readonly TurnMedia[]): readonly TurnMedia[] {
  const media = turnMedia(part);
  if (media === undefined || shown.some((item) => item.key === media.key)) return [];
  return [media.screenSource === "browser" ? { ...media, earlier: true } : media];
}

/** Photo formats that group into a mosaic; PNG charts and screens stay whole. */
const PHOTO_TYPES = new Set(["image/jpeg", "image/webp"]);

/**
 * The computer's screen, in the transcript.
 *
 * This is what makes desktop work checkable: the pane beside the chat is the
 * machine as it is right now, so it has nothing to say about a turn that ended,
 * and the answer alone asks the reader to take Puffle's word for what was on
 * screen. A recording plays inline, loops, and carries controls, because the
 * point of one is a thing that moved. An image the turn made is here for the
 * plainer reason that it was asked for: it is the answer, not evidence of one.
 *
 * The bytes are `data:` urls out of the turn's own result, so nothing here
 * fetches, and `next/image` would only put a loader in front of bytes the page
 * already holds.
 */
function Screens({ media, replyText = "", thumb = false }: {
  media: readonly TurnMedia[];
  replyText?: string;
  thumb?: boolean;
}) {
  if (media.length === 0) return null;
  const images = media.filter((item) => item.kind === "image");
  const sourceUrls = imageSourceUrls(replyText, images.length);
  const sourceUrl = (item: TurnMedia) => item.kind === "image" ? sourceUrls[images.indexOf(item)] : undefined;
  const photos = images.filter((item) => PHOTO_TYPES.has(item.mediaType));
  const groups = photoMosaicGroups(photos);

  const visuals = media.filter((item) => item.kind !== "file" && item.kind !== "site");
  const files = media.filter((item) => item.kind === "file");
  const sites = media.filter((item) => item.kind === "site");

  // Files sit on their own line under the pictures, never beside them.
  return (
    <div className="not-prose flex flex-col items-start gap-2">
      {visuals.length > 0 && <div className="flex max-w-full flex-wrap items-start gap-2">
      {visuals.map((item) =>
        photos.includes(item) ? (
          groups.has(item) && <PhotoGroup group={groups.get(item)!} key={item.key} sourceUrl={sourceUrl} thumb={thumb} />
        ) : item.kind === "recording" ? (
          <video
            className={cn(
              "w-auto max-w-full rounded-lg border border-border",
              thumb ? "max-h-32" : "max-h-96"
            )}
            controls
            key={item.key}
            loop
            muted
            playsInline
            preload="none"
            src={item.url}
          />
        ) : (
          <TranscriptImage key={`${item.key}:${item.url}`} item={item} sourceUrl={sourceUrl(item)} thumb={thumb} />
        )
      )}
      </div>}
      {files.map((item) => <DeliveredFile item={item} key={item.key} />)}
      {sites.map((item) => <PublishedSite item={item} key={item.key} />)}
    </div>
  );
}

/**
 * The icon for a delivered file. Its media type is often a generic
 * `application/octet-stream`, so the extension decides as well.
 */
function fileTypeIcon(mediaType: string, filename: string) {
  const extension = /\.([a-z0-9]{1,5})$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  if (mediaType.startsWith("image/") || /^(png|jpe?g|gif|webp|svg|avif|bmp|heic)$/.test(extension)) return FileImageIcon;
  if (/zip|tar|gzip|compressed|archive/.test(mediaType) || /^(zip|tar|gz|tgz|7z|rar)$/.test(extension)) return FileArchiveIcon;
  if (/json|javascript|typescript|x-python|x-sh|xml|html|css/.test(mediaType) || /^(json|js|ts|tsx|jsx|py|sh|html|css|xml|yaml|yml|sql)$/.test(extension)) return FileCodeIcon;
  if (mediaType.startsWith("text/") || mediaType === "application/pdf" || /^(md|pdf|docx?|txt|csv|tsv|rtf)$/.test(extension)) return FileTextIcon;
  return FileIcon;
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A file the turn delivered: its type, name and size, and one click to save it. */
function DeliveredFile({ item }: { item: TurnMedia }) {
  const filename = item.filename ?? "File";
  const Icon = fileTypeIcon(item.mediaType, filename);
  const extension = /\.([a-z0-9]{1,5})$/i.exec(filename)?.[1]?.toUpperCase();
  const meta = [extension, item.bytes === undefined ? undefined : formatFileSize(item.bytes)].filter(Boolean).join(" · ");
  return (
    <a
      aria-label={`Download ${filename}`}
      className="group/file flex w-72 max-w-full items-center gap-3 rounded-xl border border-border bg-background p-2 pr-3 transition-colors hover:bg-muted/60"
      download={filename}
      href={item.url}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Icon aria-hidden className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-page-subtitle text-foreground" title={filename}>{filename}</span>
        {meta.length > 0 && <span className="block text-caption text-muted-foreground">{meta}</span>}
      </span>
      <DownloadIcon aria-hidden className="size-4 shrink-0 text-muted-foreground transition-colors group-hover/file:text-foreground" />
    </a>
  );
}

/** A site the turn published: open it, or share it from here. */
function PublishedSite({ item }: { item: TurnMedia }) {
  const [sharing, setSharing] = useState(false);
  const title = item.title ?? "Site";
  const host = (() => { try { return new URL(item.url).host; } catch { return item.url; } })();
  return (
    <div className="flex w-80 max-w-full items-center gap-3 rounded-xl border border-border bg-background p-2 pr-2">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <GlobeIcon aria-hidden className="size-4" />
      </span>
      <a className="min-w-0 flex-1" href={item.url} rel="noopener noreferrer" target="_blank">
        <span className="block truncate text-page-subtitle text-foreground" title={title}>{title}</span>
        <span className="flex min-w-0 text-caption text-muted-foreground">
          <span className="truncate" title={host}>{host}</span>
          {item.version !== undefined && <span className="shrink-0">{` · v${String(item.version)}`}</span>}
        </span>
      </a>
      {item.siteId !== undefined && (
        <button
          aria-label={`Share ${title}`}
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={() => setSharing(true)}
          type="button"
        >
          <ShareIcon aria-hidden className="size-4" />
        </button>
      )}
      {sharing && item.siteId !== undefined && (
        <ShareSiteDialog onClose={() => setSharing(false)} siteId={item.siteId} title={title} url={item.url} />
      )}
    </div>
  );
}

/** Photos as one mosaic; a lone photo keeps its normal view. */
function PhotoGroup({ group, sourceUrl, thumb }: {
  group: readonly TurnMedia[];
  sourceUrl: (item: TurnMedia) => string | undefined;
  thumb: boolean;
}) {
  const mosaic = group.length > 1;
  return <div className={mosaic ? cn(photoMosaicGrid, "w-full") : "contents"}>
    {group.map((item, index) => (
      <TranscriptImage cell={mosaic ? photoMosaicCell(group.length, index) : undefined} item={item} key={`${item.key}:${item.url}`} sourceUrl={sourceUrl(item)} thumb={thumb} />
    ))}
  </div>;
}

/**
 * The `upload:<sha256>` id inside an attachments route, when the url names
 * one. Other image urls (blob, data, remote) have no local preview registry.
 */
function attachmentUploadId(url: string): string | undefined {
  const match = /^\/api\/chats\/[^/]+\/attachments\/([^/?#]+)/.exec(url);
  if (match === null) return undefined;
  const id = decodeURIComponent(match[1]!);
  return id.startsWith("upload:") ? id : undefined;
}

function TranscriptImage({ item, sourceUrl, thumb, cell }: { item: TurnMedia; sourceUrl?: string; thumb: boolean; cell?: string }) {
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const retryable = item.url.startsWith("/api/chats/") || item.url.startsWith("/api/public/chats/");
  const retrying = failed && retryable && attempt < 3;
  useEffect(() => {
    if (!retrying) return;
    const timer = setTimeout(() => {
      setAttempt((value) => value + 1);
      setFailed(false);
    }, 1000 * 2 ** attempt);
    return () => clearTimeout(timer);
  }, [retrying, attempt]);
  const src = retryable && attempt > 0
    ? `${item.url}${item.url.includes("?") ? "&" : "?"}imageRetry=${attempt}`
    : item.url;
  // A send that uploaded in the background keeps its composer's preview on
  // screen until the durable image it was promoted into has decoded: the swap
  // from pending row to durable row never shows a blank or a loading text.
  const uploadId = attachmentUploadId(src);
  const preview = uploadId === undefined ? undefined : uploadImagePreview(uploadId);
  const [durableReady, setDurableReady] = useState(preview === undefined);
  const previewing = preview !== undefined && !durableReady;
  const sizeKey = imageSizeKey(item.key, item.url);
  const [size, setSize] = useState(() => rememberedImageSize(sizeKey));
  const retry = () => {
    setAttempt(0);
    setFailed(false);
  };
  // A failed mosaic tile keeps its frame and a compact retry.
  if (failed && !previewing) return <div className={cn("text-page-subtitle text-muted-foreground", cell !== undefined && "flex items-center justify-center overflow-hidden rounded-[6px] bg-muted text-center", cell)} role="status">
    {retrying ? "Loading image…" : cell === undefined ? <>Image could not load. <Button variant="ghost" size="sm" onClick={retry}>Retry image</Button></> : (
      <Hint label="Image could not load">
        <Button aria-label="Retry image" size="icon-sm" variant="ghost" onClick={retry}><RefreshIcon /></Button>
      </Hint>
    )}
  </div>;
  const thumbnailClassName = cell === undefined
    ? cn("w-auto max-w-full rounded-lg border border-border", thumb ? "max-h-32" : "max-h-96")
    : "size-full rounded-[6px] bg-muted object-cover";
  const screenLabel = item.screenshotKind === "redacted_page_evidence" ? "Redacted page evidence"
    : item.screenSource === "browser" ? "Browser image evidence" : "Desktop screenshot";
  const label = item.label ?? (item.kind === "image" ? "An image Puffle made" : `${item.earlier ? "Earlier " : ""}${item.earlier ? screenLabel.toLowerCase() : screenLabel}`);
  return <div className={cn("relative", cell === undefined ? "w-fit max-w-full" : cell)}>
    <ImageViewer
      alt={label}
      caption={item.caption}
      className={cell === undefined ? undefined : "my-0 size-full rounded-[6px]"}
      onThumbnailError={() => setFailed(true)}
      sourceUrl={sourceUrl}
      onThumbnailLoad={async (event) => {
        const image = event.currentTarget;
        rememberImageSize(sizeKey, image.naturalWidth, image.naturalHeight);
        setSize(current => current?.width === image.naturalWidth && current.height === image.naturalHeight
          ? current : rememberedImageSize(sizeKey));
        if (uploadId === undefined) return;
        // Decode completion, not just the fetch, gates releasing the preview.
        await image.decode().catch(() => undefined);
        retireUploadImagePreview(uploadId);
        setDurableReady(true);
      }}
      src={src}
      thumbnailClassName={cn(thumbnailClassName, previewing && "invisible absolute inset-0 size-full object-cover")}
      thumbnailLoading="lazy"
      // A remembered size holds the image's box, so loading it does not move the chat.
      thumbnailStyle={cell === undefined && !previewing && size !== undefined ? reservedImageStyle(size, thumb ? 128 : 384) : undefined}
    />
    {previewing ? (
      // The composer's own object URL, still owned by the preview registry. It
      // stays in-flow so the row keeps the image's box while the durable img,
      // still dimensionless, loads underneath it: an absolutely positioned
      // overlay alone would collapse the bubble until the fetch finished.
      // eslint-disable-next-line @next/next/no-img-element
      <img
        alt={item.label ?? "Attached image"}
        aria-hidden
        className={thumbnailClassName}
        src={preview}
      />
    ) : null}
  </div>;
}

/** A file's name on one line, cut short when long and shown in full on hover. */
function FileNameLine({ name }: { name: string }) {
  return (
    <Hint label={name}>
      <p className="max-w-xs truncate text-muted-foreground text-page-subtitle">{name}</p>
    </Hint>
  );
}

const SHOWN_SOURCES = 6;

/**
 * The sources row is earned, not automatic: the classifier reads the turn's question and
 * only a turn that was a question shows it. The verdict is hidden until it
 * arrives, so an action turn's links never flash on screen. A verdict that
 * already arrived is used on the first render, so a remounted answer keeps its
 * height instead of growing a frame later.
 */
function TurnSources({ sessionId, sources, userText }: {
  sessionId: string | undefined;
  sources: readonly WebSearchSource[];
  userText: string;
}) {
  const [allowed, setAllowed] = useState(() => turnSourcesVerdict(userText) === true);
  useEffect(() => {
    let stale = false;
    if (sessionId !== undefined && sources.length > 0) {
      turnSourcesAllowed(sessionId, userText).then(verdict => {
        if (!stale) setAllowed(verdict);
      });
    }
    return () => { stale = true; };
  }, [sessionId, sources.length, userText]);
  if (!allowed || sources.length === 0) return null;
  return <Sources sources={sources} />;
}

/**
 * The pages the turn read, as one row of favicon chips under the answer. Each
 * chip is the domain and opens the page; past a handful the rest sit behind a
 * count so a research turn does not end in a wall of links.
 */
function Sources({ sources }: { sources: readonly WebSearchSource[] }) {
  const [expanded, setExpanded] = useState(false);
  if (sources.length === 0) return null;
  const visible = expanded ? sources : sources.slice(0, SHOWN_SOURCES);
  const hidden = sources.length - visible.length;

  return (
    <div aria-label="Sources" className="not-prose flex flex-wrap items-center gap-1.5 text-caption" data-sources="">
      <span className="mr-0.5 text-muted-foreground">Sources</span>
      {visible.map((source) => {
        const host = webSearchSourceHost(source.url);
        return (
          <Hint key={source.url} label={source.title ?? source.url}>
            <a
              aria-label={source.title ?? source.url}
              className="inline-flex max-w-56 items-center gap-1.5 rounded-full border border-border bg-muted/40 py-0.5 pr-2.5 pl-1.5 text-foreground/80 transition hover:bg-muted hover:text-foreground"
              href={source.url}
              rel="noreferrer"
              target="_blank"
            >
              <SourceIcon host={host} />
              <span className="truncate">{host}</span>
            </a>
          </Hint>
        );
      })}
      {hidden > 0 && (
        <button
          className="rounded-full border border-border px-2.5 py-0.5 text-muted-foreground transition hover:bg-muted hover:text-foreground"
          onClick={() => setExpanded(true)}
          type="button"
        >
          +{hidden} more
        </button>
      )}
    </div>
  );
}

/** Copies one message's text, and says so, or says that it could not. */
function CopyAction({ text, label, compact = false }: { text: string; label: string; compact?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const icon = compact ? { className: "size-3" } : ACTION_ICON;

  // A clipboard the browser withholds, or a write it rejects, must not look
  // like a copy that worked: the button says so instead of flashing a tick
  // over an empty clipboard.
  const copy = useCallback(async () => {
    if (typeof navigator === "undefined" || navigator.clipboard?.writeText === undefined) {
      setState("failed");
      return;
    }

    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  }, [text]);

  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <MessageAction onClick={() => void copy()} size={compact ? "icon-xs" : "icon-sm"} tooltip={state === "idle" ? label : COPY_LABEL[state]}>
      {state === "copied" ? (
        <CheckIcon {...icon} />
      ) : state === "failed" ? (
        // A copy that failed stays red under the pointer that is about to
        // try it again, so it insists past the row's hover colour.
        <XIcon {...icon} className={cn(icon.className, "text-destructive!")} />
      ) : (
        <CopyIcon {...icon} />
      )}
    </MessageAction>
  );
}

/** What can be done with an answer: taken away, or judged. */
function AnswerActions({
  messageId,
  readIds,
  sessionId,
  className,
  text,
  rating,
  onRate
}: {
  messageId: string;
  readIds?: readonly string[];
  sessionId?: string;
  className?: string;
  text: string;
  rating: AnswerRating | undefined;
  onRate?: (rating: AnswerRating) => void;
}) {
  if (text.length === 0) return null;

  return (
    <MessageActions className={cn("answer-actions -ml-2", MESSAGE_ACTIONS_TONE, className)}>
      <CopyAction label="Copy answer" text={text} />
      <ReadAloudAction key={sessionId} messageId={readIds ?? messageId} text={text} />
      {/* A rating is only offered where it can be kept: a chat with nowhere to
          write one would be a thumb that forgets it was pressed. */}
      {onRate !== undefined && (
        <>
          <MessageAction
            aria-pressed={rating === "up"}
            onClick={() => onRate("up")}
            tooltip={rating === "up" ? "Rated good" : "Good answer"}
          >
            <ThumbsUpIcon {...ACTION_ICON} className={cn(ACTION_ICON.className, rating === "up" && "text-foreground")} />
          </MessageAction>
          <MessageAction
            aria-pressed={rating === "down"}
            onClick={() => onRate("down")}
            tooltip={rating === "down" ? "Rated bad" : "Bad answer"}
          >
            <ThumbsDownIcon {...ACTION_ICON} className={cn(ACTION_ICON.className, rating === "down" && "text-foreground")} />
          </MessageAction>
        </>
      )}
    </MessageActions>
  );
}

/** Puffle's mark at the head of a turn. */
function TurnMark({ avatarPath, loader, onSettled }: { avatarPath?: string; loader?: PuffleLoaderClock; onSettled?: () => void }) {
  if (avatarPath !== undefined) return <AgentAvatar path={avatarPath} className="size-4 shrink-0" />;
  if (loader !== undefined) return <PuffleLoader clock={loader} onSettled={onSettled} className="size-[17px] shrink-0" />;
  return <PuffleStill className="size-[17px] shrink-0" />;
}

/** Observe only locally submitted turns, never every row in restored history. */
function PaintedText({ children, turnId, onPaint, measure }: {
  children: ReactNode; turnId?: string; onPaint?: (turnId: string) => void; measure: boolean;
}) {
  const node = useRef<HTMLDivElement>(null);
  const tracked = useRef(measure);
  tracked.current ||= measure;
  useEffect(() => {
    if (!measure || turnId === undefined || onPaint === undefined || node.current === null) return;
    return observeChatTextPaint(node.current, () => onPaint(turnId));
  }, [measure, turnId, onPaint]);
  // Retain the wrapper after measurement so streaming markdown is not remounted.
  return tracked.current ? <div ref={node}>{children}</div> : children;
}

interface PartProps {
  /** A later delivered user message answered this reply. */
  replyAnswered?: boolean;
  paintTurnId?: string;
  onTextPaint?: (turnId: string) => void;
  measureTextPaint?: boolean;
  part: EveMessagePart;
  role: EveMessage["role"];
  origin?: ChatOrigin;
  /** Whether the turn this part belongs to is still being run. */
  running: boolean;
  /** Whether the turn has settled on an answer, which stands in for its work. */
  answered: boolean;
  /** Whether durable later parts prove this input request already advanced. */
  continued: boolean;
  /** Whether the person sent a message after this one, closing any open question it asked. */
  sentPast: boolean;
  /** Whether the run or session that could still take this part's answer is gone. */
  questionGone?: boolean;
  /** The durable deadline for this tool approval, if it is still outstanding. */
  approvalDeadline?: PendingApprovalDeadline;
  /** The owning stored turn, even when bounded replay omitted its request event. */
  approvalTurnId?: string;
  /** Whether this viewer may submit a credential from this conversation. */
  canConnect: boolean;
  onApprovalExpired?: (turnId: string) => Promise<void>;
  onInputResponses?: (responses: readonly InputResponse[]) => void | Promise<void>;
  sessionId?: string;
  getToken?: SessionToken;
  runs?: readonly ChatRun[];
  turnStatus?: ChatRun["status"];
  /** The child stream behind this part, when it is a sub-agent call the stream has announced. */
  subagentCall?: SubagentCall;
}

/** A person's message as their bubble shows it, without the markers its attachments travel in. */
function userVisibleText(text: string): string {
  let visible = userMessageWithoutAttachedImageMarkers(text);
  try { visible = parseAttachmentReferences(visible).message; } catch { /* malformed markers remain visible */ }
  try { visible = parseDriveFileReferences(visible).message; } catch { /* malformed markers remain visible */ }
  return agentAuthoringDisplayText(visible);
}

function Part({ part, role, origin, running, answered, continued, sentPast, replyAnswered = false, questionGone = false, approvalDeadline, approvalTurnId, canConnect, onApprovalExpired, onInputResponses, sessionId, getToken, runs, turnStatus, subagentCall, paintTurnId, onTextPaint, measureTextPaint }: PartProps) {
  const attachmentUrl = useContext(ChatAttachmentUrlContext);
  if (part.type === "interaction") return <NativeInteractionPrompt key={part.interactionId} part={part}
    disabled={questionGone || continued || inputRequestTurnDead(turnStatus)} onInputResponses={onInputResponses} />;
  if (part.type === "text") {
    if (part.text.length === 0) return null;
    // What the user typed is text, not markdown to interpret: rendering it
    // through Streamdown eats their backticks, hashes and asterisks.
    if (role === "user") {
      const text = channelMessageText(part.text, origin);
      const automationTrigger = parseAutomationTriggerMessage(text);
      // An automation run's trigger envelope is model input, not something a
      // person typed: show what fired the run in plain English instead.
      if (automationTrigger !== null) return <AutomationTriggerCard trigger={automationTrigger} />;
      const images = attachedImagesInMessage(text);
      const files = attachedFilesInMessage(text);
      const generalFiles = (() => { try { return parseAttachmentReferences(text).references; } catch { return []; } })();
      const driveFiles = (() => { try { return parseDriveFileReferences(text).files; } catch { return []; } })();
      const visibleText = userVisibleText(text);
      return <>
        {visibleText.length > 0 && <ScrollClamp><UserText text={visibleText} /></ScrollClamp>}
        {files.map((file) => <FileNameLine key={file.id} name={file.filename ?? "Attached PDF"} />)}
        {generalFiles.map(({ id }) => <UploadedFileDownload key={id} id={id} sessionId={sessionId} getToken={getToken} />)}
        {driveFiles.map((file) => <DriveFileDownload key={file.id} file={file} />)}
        {sessionId !== undefined && images.map((image) => <TranscriptImage key={image.id} thumb={false} item={{
          kind: "image",
          key: image.id,
          mediaType: image.mediaType,
          label: image.filename ?? "Attached image",
          url: attachmentUrl(sessionId, image.id)
        }} />)}
      </>;
    }
    return <PaintedText turnId={paintTurnId} onPaint={onTextPaint} measure={measureTextPaint === true}>
      <AssistantReply answered={replyAnswered} streaming={running && part.state === "streaming"} text={channelAssistantMessageText(part.text, origin)} />
    </PaintedText>;
  }

  if (part.type === "file") {
    if (role === "user" && part.url?.startsWith("/api/chats/files/") === true) {
      return <UploadedFileDownload id={part.url.split("/")[4]!} sessionId={sessionId} filename={part.filename} mediaType={part.mediaType} getToken={getToken} />;
    }
    /**
     * An image a user sent is shown, because the point of sending it was that it
     * be looked at, and a message that reads "screenshot.png" leaves the chat
     * unable to say what Puffle was asked about. eve only projects a `url` for
     * parts a browser can resolve (`data:` and `http(s)`), so anything else is
     * still named rather than rendered.
     */
    if (part.url !== undefined && part.mediaType.startsWith("image/")) {
      return <TranscriptImage key={part.url} thumb={false} item={{
        kind: "image", key: part.url, url: part.url,
        mediaType: part.mediaType, label: part.filename ?? "Attached image"
      }} />;
    }
    return <FileNameLine name={part.filename ?? part.mediaType} />;
  }

  if (part.type === "dynamic-tool") {
    if (part.toolMetadata?.eve?.inputSubmitted === true) return <div data-input-pending="" className="space-y-2">
      <p>{sanitizedInputRequest(part.toolMetadata.eve.inputRequest)?.prompt}</p>
      <p aria-live="polite" className="text-muted-foreground text-caption">Answer submitted. Waiting for confirmation.</p>
    </div>;
    const automationReceipt = part.state === "output-available" && part.partial !== true
      ? readAgentCreationReceipt(part.toolName, part.output)
      : null;
    if (automationReceipt !== null) return <AgentCreationReceiptCard receipt={automationReceipt} live={running && agentCreationWatched(part.toolCallId)} />;
    const keyRequest = connectionKeyRequest(part);
    if (keyRequest !== null) {
      return <ConnectionKeyCard key={keyRequest.attempt} enabled={canConnect} request={keyRequest} sessionId={sessionId} />;
    }
    const secretRequest = secretRequestOf(part);
    if (secretRequest !== null) return <SecretRequestCard key={secretRequest.request} enabled={canConnect} request={secretRequest} />;
    if (isConnectionPart(part)) return <ConnectionCard key={part.toolCallId} part={part} enabled={canConnect} running={running} sessionId={sessionId} />;
    const inputRequest = sanitizedInputRequest(part.toolMetadata?.eve?.inputRequest);
    if (inputRequest?.kind === "question") {
      if (part.toolMetadata?.eve?.inputResponse !== undefined) return null;
      // The card itself is open below the transcript until the question is
      // settled; a question the person sent a message past stays readable,
      // marked as the one they did not answer, and a question whose run or
      // session already ended reads as expired rather than live.
      if (inputRequestSkipped(part, sentPast)) {
        return (
          <div data-question-skipped="">
            <p>{inputRequest.prompt}</p>
            <p className="text-muted-foreground text-caption">
              {sentPast && !inputRequestSettled(part) ? "Skipped: you sent a message instead of answering." : "Skipped: not answered."}
            </p>
          </div>
        );
      }
      if (inputRequestExpired(part, questionGone)) {
        return (
          <div data-question-expired="">
            <p className="text-muted-foreground">{inputRequest.prompt}</p>
            <p className="text-muted-foreground text-caption">This question expired before it was answered.</p>
          </div>
        );
      }
      return null;
    }
    if (pendingInputRequest(part) || inputRequest?.kind === "tool-approval") {
      return (
        <InputRequestPrompt
          continued={continued}
          deadline={approvalDeadline}
          turnId={approvalTurnId}
          onExpired={onApprovalExpired}
          onInputResponses={onInputResponses}
          part={part}
          sessionId={sessionId}
          // Eve completes the model turn after it asks for approval, while the
          // executor keeps the exact service call parked for the person's
          // answer. Only an explicit cancellation or failure makes that card
          // inactive.
          stopped={turnStatus === "stopped" || turnStatus === "cancelled" || turnStatus === "failed"}
        />
      );
    }
    // An answered turn puts its whole chain, failures included, behind the one
    // row that says how long it worked: the answer is what the turn came to
    // say, and the steps are there for whoever wants to check it.
    if (answered) return null;

    if (isSubagentTool(part.toolName)) {
      return (
        <SubagentActivity
          activity={activity(part, running)}
          call={subagentCall}
          callId={part.toolCallId}
          getToken={getToken}
          sessionId={sessionId}
        />
      );
    }
    return <Activity {...activity(part, running)} />;
  }

  return null;
}

/**
 * Reads only the safe metadata emitted by Puffle's own workspace tool.
 *
 * A model cannot turn prose into a credential form, and a provider response
 * cannot add arbitrary fields. The server still rechecks the connector and its
 * exact template when the form is submitted.
 */
/** A secret request card, read only from the trusted workspace tool's finished output. */
function secretRequestOf(part: EveDynamicToolPart): SecretRequest | null {
  return part.state === "output-available" && part.partial !== true ? readSecretRequest(part.toolName, part.output) : null;
}

function connectionKeyRequest(part: EveDynamicToolPart): ConnectionKeyRequest | null {
  return part.state === "output-available" && part.partial !== true ? readConnectionKeyRequest(part.toolName, part.output) : null;
}

/**
 * A credential form that looks like chat but is not chat.
 *
 * Values stay in this component's memory until one authenticated same-origin
 * request sends them directly to Executor. They are never given to Eve, the
 * model, the transcript, a checkpoint, or browser storage.
 */
function ConnectionKeyCard({ enabled, request, sessionId }: { enabled: boolean; request: ConnectionKeyRequest; sessionId?: string }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(
    request.fields.flatMap((field) => field.defaultValue === undefined ? [] : [[field.name, field.defaultValue]])
  ));
  const [scope, setScope] = useState<ConnectionScope>("personal");
  const [scopeLocked, setScopeLocked] = useState(false);
  const [canShare, setCanShare] = useState<boolean | null>(null);
  const [status, setStatus] = useState<"checking" | "ready" | "saving" | "connected" | "unavailable" | "dead">("checking");
  const [name, setName] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [keyVerification, setKeyVerification] = useState<"authentication_verified" | "unverified" | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [verification, setVerification] = useState(0);
  const complete = request.fields.every((field) => (values[field.name] ?? "").trim().length > 0);

  useEffect(() => {
    let stopped = false;
    let savingChecks = 0;
    let repairChecks = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      void connectionKeyAttempt(request.attempt)
        .then((attempt) => {
          if (stopped) return;
          setName(attempt.displayName);
          // Pending reads omit it.
          if (attempt.displayUrl !== undefined) setAddress(attempt.displayUrl);
          setAccount(attempt.account);
          setCanShare(attempt.canShare);
          setScopeLocked(attempt.scope !== null);
          if (attempt.scope !== null) setScope(attempt.scope);
          else if (!attempt.canShare) setScope("personal");
          if (attempt.status === "pending" && attempt.scope === "workspace" && !attempt.canShare) {
            setError("This connection was started for the workspace, but you no longer have permission to finish it.");
            setStatus("unavailable");
            return;
          }
          if (attempt.status === "pending") {
            // The card's own setup can die while its attempt still looks open:
            // a superseded or abandoned service is a tombstone, not a form the
            // person can still submit.
            void listConnections({ session: sessionId })
              .then((fresh) => {
                if (stopped) return;
                if (fresh.external.status === "ready") {
                  setAddress(fresh.external.integrations.find(item => item.slug === request.integration)?.displayUrl ?? null);
                }
                if (fresh.external.status === "ready" && fresh.dead.includes(request.integration)) {
                  setStatus("dead");
                  return;
                }
                setStatus("ready");
                retry = setTimeout(check, 10_000);
              })
              .catch(() => { if (!stopped) setStatus("ready"); });
            return;
          }
          if (attempt.status === "connected") {
            if (attempt.invocationEnabled === false) {
              // Each read retries setup on the saved account, so a transient
              // provider failure recovers before the card declares it dead.
              repairChecks += 1;
              if (repairChecks < 30) {
                setStatus("checking");
                retry = setTimeout(check, 2_000);
                return;
              }
              setError("The credentials were saved, but this connector needs attention. Open Plugins to retry setup for the saved account.");
              setStatus("unavailable");
            } else setStatus("connected");
            return;
          }
          if (attempt.status === "saving") {
            savingChecks += 1;
            if (savingChecks >= 90) {
              setError("This connection is still being processed. Ask Puffle to check the account before starting another connection.");
              setStatus("unavailable");
              return;
            }
            setStatus("checking");
            retry = setTimeout(check, 2_000);
            return;
          }
          setError(attempt.status === "expired"
            ? "This secure connection card has expired. Ask Puffle to start a new connection."
            : "Puffle could not safely confirm whether this connection finished. Ask it to check the account before starting another connection.");
          setStatus("unavailable");
        })
        .catch(() => {
          if (stopped) return;
          setError("This secure connection card could not be verified. Ask Puffle to start a new connection.");
          setStatus("unavailable");
        });
    };
    check();
    return () => {
      stopped = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [request.attempt, verification]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!enabled || !complete || status !== "ready") return;
    setStatus("saving");
    setError(null);
    void savePluginKey(request.integration, values, scope, request.attempt)
      .then((saved) => {
        setValues({});
        if (saved.external.status === "ready") {
          setAddress(saved.external.integrations.find(item => item.slug === request.integration)?.displayUrl ?? null);
        }
        setAccount(saved.account);
        setKeyVerification(saved.verification);
        setOpen(false);
        setStatus("connected");
      })
      .catch((cause: unknown) => {
        setValues({});
        setError(cause instanceof Error ? cause.message : "That credential was not accepted.");
        setStatus("checking");
        setVerification((current) => current + 1);
      });
  };

  if (status === "checking" || (canShare === null && status !== "unavailable" && status !== "dead")) {
    return (
      <ConnectionCardFrame integration={request.integration} name={name ?? connectionServiceName(request.integration, sessionId)} address={address} checking />
    );
  }

  if (status === "dead") {
    return <ConnectionCardFrame integration={request.integration} name={name ?? request.integration} address={address} cancelled />;
  }

  if (status === "connected") {
    const detail = savedKeyDetail(name ?? request.integration, account, keyVerification);
    return <div className="flex flex-col gap-2">
      <ConnectionCardFrame integration={request.integration} name={name ?? request.integration} address={address} connected />
      {detail !== null && <span className="text-caption text-puffle-muted">{detail}</span>}
    </div>;
  }

  if (status === "unavailable") {
    return (
      <div className={cn(CHAT_CARD_SURFACE, "not-prose p-4 text-body text-puffle-muted")} role="status">
        {error ?? "This secure connection card is no longer available."}
      </div>
    );
  }

  if (name === null) return null;

  return (
    <>
      <ConnectionCardFrame integration={request.integration} name={name} address={address}>
        <ActionButton size="sm" variant="primary" disabled={!enabled || status === "saving"} onClick={() => setOpen(true)}>Connect</ActionButton>
      </ConnectionCardFrame>
      {!enabled && <p className="text-caption text-puffle-muted">This chat is read-only.</p>}
      <CredentialDialog name={name} open={open} onOpenChange={(next) => {
        if (status === "saving") return;
        setOpen(next);
        if (!next) setValues(Object.fromEntries(request.fields.flatMap(field => field.defaultValue === undefined ? [] : [[field.name, field.defaultValue]])));
      }}>
    <form
      aria-label={`Connect ${name}`}
      className="not-prose flex flex-col gap-4 text-body"
      onSubmit={submit}
    >
      <CredentialSetupGuide integration={request.integration} kind="key" name={name} />
      {request.fields.map((field) => (
        <label className={CHAT_DIALOG_FIELD_LABEL} key={field.name}>
          <span>{credentialFieldLabel(field.label)}</span>
          {field.options === undefined ? (
            <input
              autoCapitalize="none"
              autoComplete="off"
              placeholder={credentialFieldPlaceholder(field.label)}
              className={cn(CREDENTIAL_CONTROL, "font-mono")}
              disabled={!enabled || status === "saving"}
              maxLength={8192}
              name={field.name}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              spellCheck={false}
              type={field.secret === false ? "text" : "password"}
              value={values[field.name] ?? ""}
            />
          ) : (
            <select
              className={CREDENTIAL_CONTROL}
              disabled={!enabled || status === "saving"}
              name={field.name}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              value={values[field.name] ?? field.defaultValue ?? ""}
            >
              {field.options.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          )}
        </label>
      ))}
      {canShare ? (
        <label className={CHAT_DIALOG_FIELD_LABEL}>
          <span>Who can use this account?</span>
          <select
            aria-label={`${name} connection scope`}
            className={CREDENTIAL_CONTROL}
            disabled={!enabled || status === "saving" || scopeLocked}
            onChange={(event) => setScope(event.target.value as ConnectionScope)}
            value={scope}
          >
            <option value="personal">Only me</option>
            <option value="workspace">Everyone in this workspace</option>
          </select>
        </label>
      ) : (
        <div className={CHAT_DIALOG_FIELD_LABEL}>
          <span>Who can use this account?</span>
          <span className="text-body text-puffle-muted">Only me</span>
        </div>
      )}
      {error !== null && <ChatCardAlert>{error}</ChatCardAlert>}
      <ChatCardFooter note={enabled ? undefined : "This chat is read-only."}>
        <ActionButton disabled={!enabled || !complete || status === "saving"} size="sm" type="submit" variant="primary">
          {status === "saving" ? "Saving and checking..." : `Connect ${name}`}
        </ActionButton>
      </ChatCardFooter>
    </form>
      </CredentialDialog>
    </>
  );
}

/**
 * What the call will do, shown open under the title. A message a person will
 * receive is shown as the message they will see, with who it goes to above it.
 * Anything else is a list of fields, one per row, with long text kept whole.
 */
function ApprovalSpecifics({ details }: { readonly details: NonNullable<ApprovalCardHeading["details"]> }) {
  const messages = details.filter((detail) => detail.message === true);
  const fields = details.filter((detail) => detail.message !== true);
  if (messages.length > 0) {
    return <div className="grid min-w-0 gap-2 rounded-[12px] bg-[var(--hover)] p-3 text-body" data-approval-specifics="message">
      {fields.map((detail, index) => <div className="min-w-0 break-words text-caption text-puffle-muted" key={`${detail.label}-${index}`}>
        {detail.label} <span className="text-puffle">{detail.value}</span>
      </div>)}
      {messages.map((detail, index) => <blockquote
        aria-label={detail.label}
        className="approval-message ml-auto max-h-60 max-w-[85%] overflow-y-auto whitespace-pre-wrap break-words rounded-[16px] px-4 py-2"
        key={`${detail.label}-${index}`}
      >{detail.value}</blockquote>)}
    </div>;
  }
  return <dl className="grid min-w-0 border-t border-border text-body" data-approval-specifics="fields">
    {fields.map((detail, index) => <div className="grid grid-cols-[minmax(4rem,7rem)_1fr] gap-3 border-b border-border py-2" key={`${detail.label}-${index}`}>
      <dt className="min-w-0 break-words text-puffle-muted">{detail.label}</dt>
      <dd className={cn("min-w-0 break-words text-puffle", detail.block && "max-h-60 overflow-y-auto whitespace-pre-wrap")}>{detail.value}</dd>
    </div>)}
  </dl>;
}

/** The approval's service, account, action and tool. Internal account ids stay hidden, as in the question. */
function ApprovalDetails({ intent }: { readonly intent: ApprovalIntent }) {
  const service = intent.service === intent.service.toLocaleLowerCase()
    ? `${intent.service.slice(0, 1).toLocaleUpperCase()}${intent.service.slice(1)}`
    : intent.service;
  const account = intent.account !== null && !/^(?:account|member|org|team|user|workspace)_[A-Za-z0-9]+$/u.test(intent.account)
    ? intent.account : null;
  const whose = intent.scope === "personal" ? "Personal" : intent.scope === "workspace" ? "Shared" : null;
  const rows: readonly (readonly [string, ReactNode])[] = [
    ["Service", service],
    ...(account !== null || whose !== null ? [["Account", [account, whose].filter(Boolean).join(" · ")] as const] : []),
    ["Action", intent.action],
    ...(intent.tool ? [["Tool", <code className="break-all" key="tool">{intent.tool}</code>] as const] : [])
  ];
  return <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
    {rows.map(([label, value]) => <Fragment key={label}>
      <dt>{label}</dt>
      <dd className="min-w-0 break-words text-puffle">{value}</dd>
    </Fragment>)}
  </dl>;
}

/**
 * What the paused call would send, as the runtime bounded it: the recipient,
 * subject and text the person is approving, not the model's account of them.
 */
function ApprovalPreview({ fields }: { readonly fields: readonly { readonly label: string; readonly value: string; readonly truncated?: true }[] }) {
  return <dl aria-label="What this would send" className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 rounded-md border border-border bg-muted/30 px-3 py-2 text-caption text-muted-foreground">
    {fields.map((field, index) => <Fragment key={`${index}:${field.label}`}>
      <dt className="first-letter:uppercase">{field.label}</dt>
      <ApprovalPreviewValue truncated={field.truncated === true} value={field.value} />
    </Fragment>)}
  </dl>;
}

/** A long value, such as an email body, shows its start and opens in full on request. */
const APPROVAL_PREVIEW_FOLD = 400;

function ApprovalPreviewValue({ value, truncated }: { readonly value: string; readonly truncated: boolean }) {
  const [open, setOpen] = useState(false);
  const long = value.length > APPROVAL_PREVIEW_FOLD;
  // A value the preview itself cut is never offered as the whole text.
  const more = truncated ? `Show the first ${value.length.toLocaleString("en-US")} characters` : `Show all (${value.length.toLocaleString("en-US")} characters)`;
  return <dd className="min-w-0 whitespace-pre-wrap break-words text-puffle">
    {long && !open ? `${value.slice(0, APPROVAL_PREVIEW_FOLD).trimEnd()}…` : value}
    {long && <button className="ml-1 text-muted-foreground underline underline-offset-2 hover:text-foreground" onClick={() => setOpen(current => !current)} type="button">
      {open ? "Show less" : more}
    </button>}
    {truncated && (open || !long) && <span className="mt-1 block text-muted-foreground">Partial preview: the text this would send is longer than shown.</span>}
  </dd>;
}

function NativeInteractionPrompt({ part, disabled, onInputResponses }: {
  readonly part: Extract<EveMessagePart, { readonly type: "interaction" }>;
  readonly disabled: boolean;
  readonly onInputResponses?: (responses: readonly InputResponse[]) => void | Promise<void>;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  if (part.request.kind === "sign-in") return null;
  const request = sanitizedInputRequest({ requestId: part.interactionId,
    kind: part.request.kind === "approval" ? "tool-approval" : part.request.kind,
    prompt: part.request.prompt, options: part.request.options, allowFreeform: part.request.allowFreeform });
  const settled = part.status === "settled";
  const waiting = !settled && (submitted || part.answer !== undefined);
  const enabled = !disabled && !settled && !waiting && onInputResponses !== undefined;
  const answer = part.answer === undefined ? undefined : {
    requestId: part.interactionId, optionId: part.answer.optionId, text: part.answer.text
  };
  const outcome = part.outcome === "accepted"
    ? answer === undefined ? "Confirmed." : describeInputResponse(request.options, answer) ?? "Confirmed."
    : part.outcome === "declined" ? "Declined." : part.outcome === "expired" ? "Expired."
      : part.outcome === "withdrawn" || part.outcome === "interrupted" || part.outcome === "abandoned" ? "Cancelled."
        : "Could not complete this request.";
  const submit = async (response: InputResponse) => {
    if (!enabled || inFlight.current || onInputResponses === undefined) return;
    inFlight.current = true;
    setSubmitted(true);
    setError(null);
    try {
      await onInputResponses([response]);
    } catch (cause: unknown) {
      inFlight.current = false;
      setSubmitted(false);
      setError(cause instanceof Error ? cause.message : "Could not send your response.");
    }
  };
  const freeform = request.allowFreeform === true || (request.kind === "question" && (request.options?.length ?? 0) === 0);
  return <div className={cn(CHAT_CARD_SURFACE, "space-y-3 p-4")} data-native-interaction={part.interactionId}>
    <p>{request.prompt}</p>
    {settled ? <p className="text-muted-foreground text-caption">{outcome}</p> : <>
      <div className="flex flex-wrap gap-2">
        {request.options?.map(option => <Button key={option.id} type="button" disabled={!enabled}
          onClick={() => { void submit({ requestId: part.interactionId, optionId: option.id }); }}>{option.label}</Button>)}
      </div>
      {freeform && <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        if (text.trim().length > 0) void submit({ requestId: part.interactionId, text });
      }}>
        <label htmlFor={id}>Your answer</label>
        <textarea className="w-full rounded-md border p-2" id={id} disabled={!enabled} value={text}
          onChange={event => setText(event.target.value)} />
        <Button type="submit" disabled={!enabled || text.trim().length === 0}>Send answer</Button>
      </form>}
      {waiting && <p aria-live="polite" className="text-muted-foreground text-caption">Answer submitted. Waiting for confirmation.</p>}
      {!waiting && disabled && <p className="text-muted-foreground text-caption">This request is no longer active.</p>}
    </>}
    {error !== null && <p role="alert">{error}</p>}
  </div>;
}

/** Keeps Puffle's approval wording without renaming options beyond the known pair. */
function approvalLabel(
  option: { readonly id: string; readonly label: string },
  connection: boolean
): string {
  if (option.id === "approve") return "Approve";
  if (connection && (option.id === "cancel" || option.id === "deny" || option.id === "reject")) return "Reject";
  if (option.id === "cancel" || option.id === "deny" || option.id === "reject") return "Not now";
  return option.label;
}

/** The workspace directory, so a removal card names the person or invitation behind an id. */
function useApprovalDirectory(target: string | null): ApprovalDirectory | undefined {
  const [directory, setDirectory] = useState<ApprovalDirectory | undefined>(undefined);
  useEffect(() => {
    if (target === null) return;
    let live = true;
    void getOrganization().then((next) => { if (live) setDirectory(next); }).catch(() => undefined);
    return () => { live = false; };
  }, [target]);
  return target === null ? undefined : directory;
}

function InputRequestPrompt({
  continued,
  deadline,
  turnId,
  onExpired,
  onInputResponses,
  part,
  sessionId,
  stopped
}: {
  readonly continued: boolean;
  readonly deadline?: PendingApprovalDeadline;
  readonly turnId?: string;
  readonly onExpired?: (turnId: string) => Promise<void>;
  readonly onInputResponses?: (responses: readonly InputResponse[]) => void | Promise<void>;
  readonly part: ToolPart;
  readonly sessionId?: string;
  /** The turn settled before this request was answered. */
  readonly stopped: boolean;
}) {
  const request = sanitizedInputRequest(part.toolMetadata?.eve?.inputRequest);
  const response = part.toolMetadata?.eve?.inputResponse;
  const nativeApproval = request?.kind === "tool-approval" && (part.toolName === "workspace" || part.toolName === "chats");
  const nativePrompt = nativeApproval ? nativeManagementApprovalWording(part.toolName, part.input) : null;
  const [busy, setBusy] = useState(false);
  const [submittedApproval, setSubmittedApproval] = useState<{ readonly approved: boolean; readonly summary: string } | null>(null);
  const [expiring, setExpiring] = useState(false);
  const [expired, setExpired] = useState(false);
  const [renewalState, setRenewalState] = useState<"idle" | "requesting" | "requested">("idle");
  const [stoppingWait, setStoppingWait] = useState(false);
  const [expiryFailures, setExpiryFailures] = useState(0);
  const expiryAttempted = useRef(false);
  const responseInFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [reconnectNeeded, setReconnectNeeded] = useState(false);
  const live =
    request?.kind === "tool-approval" && response === undefined && submittedApproval === null && !continued && !stopped &&
      part.state === "approval-requested";
  // A push waits on eve's own card, so no parked call holds its words.
  const gitPushPrompt = request?.kind === "tool-approval" ? gitPushApprovalWording(part.toolName, part.input) : null;
  const directory = useApprovalDirectory(nativeApproval ? nativeApprovalTarget(part.toolName, part.input) : null);
  const fixedHeading = nativeApproval ? nativeManagementApprovalCard(part.toolName, part.input, directory)
    : request?.kind === "tool-approval" ? gitPushApprovalCard(part.toolName, part.input) : null;
  const askIntent = request?.kind === "tool-approval" && !nativeApproval && gitPushPrompt === null;
  const pendingIntent = usePendingApproval(askIntent ? sessionId : undefined, askIntent ? part.toolCallId : undefined, live);
  const intent = nativeApproval ? null : pendingIntent;
  const effectiveDeadline = useMemo(
    () => authoritativeApprovalDeadline(deadline, intent?.expiresAt),
    [deadline, intent?.expiresAt]
  );
  const expiresAt = effectiveDeadline?.expiresAt ?? intent?.expiresAt;
  const preserveTurn = intent?.renewable === true || (sessionId !== undefined && intent == null);
  const declined = submittedApproval?.approved === false || ["cancel", "deny", "reject"].includes(response?.optionId ?? "");
  const closedState = intent?.requestState === "closed" ? "closed"
    : intent?.requestState === "expired" ? "expired"
    : intent?.requestState === "declined" || (intent?.renewable === true && declined) ? "declined"
      : preserveTurn && (expired || (expiresAt !== undefined && expiresAt <= Date.now())) ? "expired" : undefined;

  /**
   * The time comes from Eve's durable event, so this also fires promptly after
   * reopening a chat whose person left an approval unanswered.
   */
  useEffect(() => {
    if (!live || busy || expiring || expired || expiryAttempted.current || (sessionId !== undefined && intent === undefined)) return;
    if (intent?.requestState === "expired" || intent?.requestState === "closed" || intent?.requestState === "declined") return;
    if (preserveTurn) {
      if (expiresAt === undefined) return;
      const timer = setTimeout(() => {
        if (!responseInFlight.current) setExpired(true);
      }, Math.max(0, expiresAt - Date.now()));
      return () => clearTimeout(timer);
    }
    if (effectiveDeadline === undefined || onExpired === undefined) return;
    let active = true;
    const expire = () => {
      if (!active || responseInFlight.current) return;
      expiryAttempted.current = true;
      setExpiring(true);
      setError(null);
      void onExpired(effectiveDeadline.turnId)
        .then(() => {
          if (active) setExpired(true);
        })
        .catch((cause: unknown) => {
          expiryAttempted.current = false;
          if (!active) return;
          setError(cause instanceof Error ? cause.message : "Puffle could not stop the expired approval.");
          setExpiryFailures((current) => current + 1);
          setExpiring(false);
        });
    };
    const remaining = effectiveDeadline.expiresAt - Date.now();
    const retryDelay = expiryFailures === 0 ? 0 : Math.min(30_000, 1_000 * (2 ** (expiryFailures - 1)));
    const timer = setTimeout(expire, Math.max(0, remaining, retryDelay));
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [busy, effectiveDeadline, expired, expiresAt, expiring, expiryFailures, intent, live, onExpired, preserveTurn, sessionId]);

  const renew = () => {
    if (sessionId === undefined || intent?.renewable !== true || closedState === undefined
      || busy || responseInFlight.current || renewalState !== "idle" || onInputResponses === undefined) return;
    responseInFlight.current = true;
    setBusy(true);
    setRenewalState("requesting");
    setError(null);
    void renewApprovalCard(sessionId, part.toolCallId, true)
      .then(() => setRenewalState("requested"))
      .catch((cause: unknown) => {
        responseInFlight.current = false;
        setRenewalState("idle");
        const reconnect = cause instanceof ApiError && cause.details?.reason === "account_unavailable";
        setReconnectNeeded(reconnect);
        setError(reconnect ? "Reconnect the original account below, then allow this check. Your completed work is saved."
          : "Could not continue this check. Your completed work is saved. Try again.");
      })
      .finally(() => setBusy(false));
  };

  const skip = () => {
    if (!request || !sessionId || intent?.renewable !== true || busy || responseInFlight.current) return;
    responseInFlight.current = true;
    setBusy(true);
    setError(null);
    void answerApprovalCard(sessionId, part.toolCallId, request.requestId, "decline")
      .then(() => { setSubmittedApproval(submittedSummary("cancel")); setExpired(false); })
      .catch(() => { responseInFlight.current = false; setError("Could not skip this check. Try again."); })
      .finally(() => setBusy(false));
  };

  // Closing the exact parked turn settles its server-side approvals too. An
  // accepted cancellation is not completion: keep waiting for the turn event.
  const stopWaiting = () => {
    const targetTurnId = deadline?.turnId ?? turnId;
    if (closedState !== "expired" || stopped || targetTurnId === undefined || onExpired === undefined
      || busy || responseInFlight.current || stoppingWait || renewalState !== "idle") return;
    responseInFlight.current = true;
    setStoppingWait(true);
    setError(null);
    void onExpired(targetTurnId).catch((cause: unknown) => {
      responseInFlight.current = false;
      setStoppingWait(false);
      setError(cause instanceof Error ? cause.message : "Could not stop the waiting task. Try again.");
    });
  };

  const submittedSummary = (optionId: string): { readonly approved: boolean; readonly summary: string } => {
    const approved = optionId === "approve";
    return {
      approved,
      summary: intent == null
        ? approved ? "Approved." : "Not approved."
        : approvalOutcomeWording(intent, approved)
    };
  };

  const sendAnswer = async (optionId: string) => {
    if (request === undefined) return;
    if (intent?.renewable === true && sessionId !== undefined) {
      await answerApprovalCard(sessionId, part.toolCallId, request.requestId, optionId === "approve" ? "approve" : "decline");
      return;
    }
    await onInputResponses?.([{ optionId, requestId: request.requestId }]);
  };

  const answer = (optionId: string) => {
    if (request === undefined || busy || responseInFlight.current || onInputResponses === undefined
      || closedState !== undefined || (expiresAt !== undefined && expiresAt <= Date.now())
      || (nativeApproval && nativePrompt === null && optionId === "approve")) return;
    responseInFlight.current = true;
    setBusy(true);
    setError(null);
    void sendAnswer(optionId)
      .then(() => setSubmittedApproval(submittedSummary(optionId)))
      .catch((cause: unknown) => {
        responseInFlight.current = false;
        setError(cause instanceof Error ? cause.message : "Could not send your response.");
      })
      .finally(() => setBusy(false));
  };

  /**
   * Says yes to this one call and to every call like it, then answers the
   * question in front of the person so the parked call goes through. The rule is
   * written from what Puffle recorded when the call paused, so this button cannot
   * allow anything wider than what is being asked about.
   */
  const allowAlways = (optionId: string) => {
    if (
      sessionId === undefined ||
      request === undefined ||
      onInputResponses === undefined ||
      closedState !== undefined ||
      (expiresAt !== undefined && expiresAt <= Date.now()) ||
      busy ||
      responseInFlight.current
    ) return;
    responseInFlight.current = true;
    setBusy(true);
    setError(null);
    void alwaysAllowPending(sessionId, part.toolCallId)
      .then(() => intent?.renewable === true ? undefined : sendAnswer(optionId))
      .then(() => setSubmittedApproval(submittedSummary(optionId)))
      .catch((cause: unknown) => {
        responseInFlight.current = false;
        setError(cause instanceof Error ? cause.message : "That could not be allowed from here.");
      })
      .finally(() => setBusy(false));
  };

  if (request === undefined) return null;
  if (request.kind === "tool-approval" && (intent?.requestState === "continuing" || renewalState === "requested")) {
    return response !== undefined || continued ? null : <div className={cn(CHAT_CARD_SURFACE, "p-3 text-body")} data-goal-request-id={request.requestId} role="status">Continuing your task.</div>;
  }
  if (request.kind === "tool-approval") {
    if (closedState === undefined && (response !== undefined || continued || part.state !== "approval-requested")) return null;
  }
  const selected = request.options?.find((option) => option.id === response?.optionId);
  const yes = request.options?.find((option) => option.id === "approve");
  // A question about a call is asked in puffle's words whether or not the ledger
  // could say which call it is: eve's own prompt names the tool it parked, and
  // that name is machinery the reader is not supposed to meet.
  if (submittedApproval !== null && (closedState === undefined || !submittedApproval.approved)) {
    const OutcomeIcon = submittedApproval.approved ? CircleCheckIcon : CircleXIcon;
    return (
      <div className={cn(CHAT_CARD_SURFACE, "not-prose inline-flex max-w-full items-center gap-2 px-3 py-2 text-body")} data-goal-request-id={request.requestId}>
        <OutcomeIcon aria-hidden="true" className="size-4 shrink-0 text-puffle-muted" />
        <span>{submittedApproval.summary} Continuing...</span>
      </div>
    );
  }

  if (request.kind === "tool-approval" && !nativeApproval && live && sessionId !== undefined && onInputResponses !== undefined && intent === undefined) {
    return (
      <div className={cn(CHAT_CARD_SURFACE, "not-prose inline-flex max-w-full items-center gap-2 px-3 py-2 text-body text-puffle-muted")} data-goal-request-id={request.requestId}>
        <PuffleMark animate="bob" className="size-4 shrink-0" />
        <span>Loading approval…</span>
      </div>
    );
  }

  const prompt = nativeApproval
    ? nativePrompt ?? "Approval details could not be loaded. Reopen the chat before approving."
    : intent != null
      ? approvalWording(intent)
      : gitPushPrompt !== null
        ? gitPushPrompt
        : request.kind === "tool-approval"
          ? APPROVAL_WORDING_UNKNOWN
          : request.prompt;

  const approval = request.kind === "tool-approval";
  const waitingNote = live && expiresAt !== undefined && !expiring && !expired && closedState === undefined && preserveTurn
    ? "Only this action will run when you allow it. Your completed work is saved."
    : undefined;
  // A card names its service or area above a short action; the full sentence stays its accessible name.
  const heading = fixedHeading ?? (approval && intent != null ? approvalTitle(intent) : null);
  const details = heading?.details ?? intent?.details ?? [];
  const specifics = approval && details.length > 0;
  const choosing = closedState === undefined && !expired && !stopped && !expiring && response === undefined && !continued
    && request.options !== undefined && request.options.length > 0;
  // The way out first, the yes last.
  const leadsTo = (option: { readonly id: string; readonly style?: string }) => option.style === "primary" || option.id === "approve";
  const optionButton = (option: NonNullable<typeof request.options>[number]) => (
    <ActionButton
      disabled={busy || onInputResponses === undefined || part.state !== "approval-requested" || (nativeApproval && nativePrompt === null && leadsTo(option))}
      key={option.id}
      onClick={() => answer(option.id)}
      size="sm"
      variant={option.style === "danger" ? "danger" : leadsTo(option) ? "primary" : "outline"}
    >
      {approval ? intent?.renewable === true && option.id === "approve" ? "Allow this check"
        : intent?.renewable === true && ["cancel", "deny", "reject"].includes(option.id) ? "Skip this check"
          : approvalLabel(option, intent?.kind === "connection") : option.label}
    </ActionButton>
  );

  return (
    <div className={cn(CHAT_CARD_SURFACE, "not-prose grid gap-3 p-4 text-body")} data-goal-request-id={request?.requestId} tabIndex={-1}>
      <ChatCardHeader
        eyebrow={heading?.eyebrow ?? undefined}
        title={heading === null ? prompt : <><span aria-hidden="true">{heading.title}</span><span className="sr-only">{prompt}</span></>}
      >
        {approval && intent != null && intent.pattern != null && (
          <ChatCardDetails>
            <ApprovalDetails intent={intent} />
            {closedState === undefined && intent.pattern != null && (
              <p className="mt-1">
                {intent.scope === "personal"
                  ? "Always run saves permission for this tool on your personal accounts in this workspace."
                  : "Always run saves permission for this tool on shared accounts in this workspace."}
              </p>
            )}
          </ChatCardDetails>
        )}
      </ChatCardHeader>
      {specifics && <ApprovalSpecifics details={details} />}
      {!specifics && approval && intent?.preview !== undefined && intent.preview.length > 0 && <ApprovalPreview fields={intent.preview} />}
      {heading?.note !== undefined && <ChatCardMeta>{heading.note}</ChatCardMeta>}
      {closedState !== undefined ? (
        <ChatCardFooter note={stoppingWait && stopped
          ? "Stopped waiting for approval. Your completed work is preserved."
          : closedState === "closed"
          ? "This approval was closed, so the action did not run."
          : closedState === "expired"
          ? "This check still needs your permission. Your completed work is saved."
          : "This approval was declined. Your completed work is preserved."}>
          {closedState === "expired" && !stopped && intent?.renewable === true && onInputResponses !== undefined && (
            <ActionButton disabled={busy || renewalState !== "idle"} onClick={skip} size="sm" variant="outline">Skip this check</ActionButton>
          )}
          {closedState === "expired" && intent?.renewable !== true && !stopped && (deadline !== undefined || turnId !== undefined) && onExpired !== undefined && (
            <ActionButton disabled={busy || stoppingWait || renewalState !== "idle"} onClick={stopWaiting} size="sm" variant="outline">
              {stoppingWait ? "Stopping wait" : "Stop waiting"}
            </ActionButton>
          )}
          {!stoppingWait && intent?.renewable === true && sessionId !== undefined && onInputResponses !== undefined && (
            <ActionButton disabled={busy || renewalState !== "idle"} onClick={renew} size="sm" variant="outline">
              {renewalState === "requesting" ? "Continuing" : renewalState === "requested" ? "Continuing this check" : "Allow this check"}
            </ActionButton>
          )}
        </ChatCardFooter>
      ) : expired ? (
        <ChatCardDescription>Approval timed out, so Puffle stopped this task.</ChatCardDescription>
      ) : stopped ? (
        <ChatCardDescription>This approval is no longer active.</ChatCardDescription>
      ) : expiring ? (
        <ChatCardDescription>Approval timed out. Stopping this task...</ChatCardDescription>
      ) : response === undefined && !continued ? (
        request.options && request.options.length > 0 ? (
          <ChatCardFooter note={waitingNote}>
            <div aria-label={prompt} className="flex flex-wrap justify-end gap-2" role="group">
              {request.options.filter((option) => !leadsTo(option)).map(optionButton)}
              {intent != null && intent.pattern !== null && yes !== undefined && (
                <ActionButton
                  disabled={busy || onInputResponses === undefined || sessionId === undefined}
                  onClick={() => allowAlways(yes.id)}
                  size="sm"
                  variant="outline"
                >
                  Always run this tool
                </ActionButton>
              )}
              {request.options.filter(leadsTo).map(optionButton)}
            </div>
          </ChatCardFooter>
        ) : (
          <>
            <ChatCardDescription>Reply in the chat to continue.</ChatCardDescription>
          </>
        )
      ) : (
        <ChatCardDescription>
          {response === undefined
            ? "Response recorded."
            : `Responded: ${describeInputResponse(request.options, response) ?? selected?.label ?? response.optionId}`}
        </ChatCardDescription>
      )}
      {error !== null && <ChatCardAlert>{error}</ChatCardAlert>}
      {reconnectNeeded && intent?.reconnect && sessionId && onInputResponses !== undefined
        ? <ApprovalAccountReconnect intent={intent} sessionId={sessionId} callId={part.toolCallId} /> : null}
      {waitingNote !== undefined && !choosing && <ChatCardMeta>{waitingNote}</ChatCardMeta>}
    </div>
  );
}

/**
 * React identity for each row, so a message keeps one row from the moment it
 * is sent through Eve's receipt to stored history. A user message is keyed by
 * the delivery its browser sent. Eve stamps a turn's receipts with every
 * delivery the turn has taken, in the order it accepted them, so in Eve's
 * order the turn's k-th user message owns the k-th delivery. A row drawn in
 * another order keeps the delivery it was given in Eve's order. Other rows keep
 * their message key, which reading positions and history pages also use.
 */
export function transcriptRowKeys(messages: readonly EveMessage[]): string[] {
  const userCount = new Map<string, number>();
  const used = new Set<string>();
  return messages.map((message) => {
    let key: string | undefined;
    const ids = messageDeliveryIds(message);
    const own = message.role === "user" ? rowDeliveryId(message) : undefined;
    if (own !== undefined) {
      key = `user:${own}`;
    } else if (message.role === "user" && message.metadata?.optimistic === true) {
      key = ids.length === 1 ? `user:${ids[0]}` : undefined;
    } else if (message.role === "user" && message.metadata?.turnId !== undefined && ids.length > 0) {
      const index = userCount.get(message.metadata.turnId) ?? 0;
      userCount.set(message.metadata.turnId, index + 1);
      key = ids[index] === undefined ? undefined : `user:${ids[index]}`;
    }
    if (key === undefined || used.has(key)) key = transcriptMessageKey(message);
    used.add(key);
    return key;
  });
}

/** Moves each trailing steer to the row right after its answer, keeping its row key. */
export function withTrailingSteersAfterAnswers(messages: readonly EveMessage[], steers: SteerPlacement): readonly EveMessage[] {
  if ([...steers.trailing].every(([steer, answer]) => steer > answer)) return messages;
  const after = new Map<number, number[]>();
  for (const [steer, answer] of steers.trailing) after.set(answer, [...after.get(answer) ?? [], steer]);
  return messages.flatMap((message, index) => steers.trailing.has(index) ? []
    : [message, ...(after.get(index) ?? []).sort((left, right) => left - right).map(steer => messages[steer]!)]);
}

/** Where each steer is drawn inside its turn's answer. */
interface SteerPlacement {
  /** Steer rows drawn inside an answer instead of as their own row. */
  readonly rows: ReadonlySet<number>;
  /** Steers after everything their answer has written so far, drawn as rows below it, by their answer row. */
  readonly trailing: ReadonlyMap<number, number>;
  /** For each answer row, its steers and the part where each one's step begins. */
  readonly byAnswer: ReadonlyMap<number, readonly { readonly messageIndex: number; readonly partIndex: number }[]>;
}

/**
 * Eve inserts every user message of a turn before the turn's one answer
 * message, and decides only on receipt whether a message steers the running
 * turn or starts the next one. Rows are already in the chat log's order,
 * then the running turn's; this only decides which messages are drawn inside
 * an answer:
 *
 * - A message sent into a running answer is a row right below that answer.
 *   If Eve takes it into that turn, the answer's later steps are drawn below
 *   it, inside the answer; if Eve makes it the next turn, it stays that row.
 * - A message sent before its turn's answer appeared is its own row, so the
 *   answer that follows is drawn below it.
 * - A message this tab did not watch arrive, such as saved history, is drawn
 *   where Eve recorded it: a steer where its step begins in its answer.
 */
export function steerPlacements(
  messages: readonly EveMessage[],
  rowKeys: readonly string[] = messages.map(transcriptMessageKey),
  memory: Map<string, FirstPlacement> = new Map()
): SteerPlacement {
  const answers = new Map<string, number>();
  const answerByKey = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    answerByKey.set(rowKeys[index]!, index);
    if (message.metadata?.turnId !== undefined && !answers.has(message.metadata.turnId)) answers.set(message.metadata.turnId, index);
  });
  const rows = new Set<number>();
  const byAnswer = new Map<number, { messageIndex: number; partIndex: number }[]>();
  const trailing = new Map<number, number>();
  const place = (messageIndex: number, answerIndex: number, partIndex: number) => {
    // Like Devin's message sent mid-answer, it is a row below the answer until
    // the answer goes on past it, so the answer's sources and actions stay
    // above it and the bubble keeps its row whichever turn Eve gives it.
    if (partIndex >= messages[answerIndex]!.parts.length) {
      trailing.set(messageIndex, answerIndex);
      return;
    }
    rows.add(messageIndex);
    byAnswer.set(answerIndex, [...byAnswer.get(answerIndex) ?? [], { messageIndex, partIndex }]);
  };
  const stepStart = (answerIndex: number, step: number) => {
    const parts = messages[answerIndex]!.parts;
    // Compact saved progress can omit empty steps. Their recorded indexes,
    // rather than the number of remaining markers, locate the steering boundary.
    const indexed = parts.findIndex(part => "stepIndex" in part && typeof part.stepIndex === "number" && part.stepIndex >= step);
    if (indexed >= 0) return parts[indexed - 1]?.type === "step-start" ? indexed - 1 : indexed;
    if (parts.some(part => "stepIndex" in part && typeof part.stepIndex === "number")) return parts.length;
    let starts = 0;
    for (const [index, part] of parts.entries()) {
      if (part.type !== "step-start") continue;
      if (starts === step) return index;
      starts += 1;
    }
    return parts.length;
  };
  // As on Devin, work done before a steer's step is drawn above the steer,
  // even one sent before that work showed. Text or a card drawn first keeps
  // the steer where it was first drawn, so what the person read stays put.
  const onlyWorkBefore = (answerIndex: number, partIndex: number) => {
    const answer = messages[answerIndex]!;
    const before = answer.parts.slice(0, partIndex);
    return !before.some(part => part.type === "text"
      ? part.text.trim().length > 0
      : part.type === "dynamic-tool" && part.toolMetadata?.eve?.inputRequest !== undefined)
      && shownMedia(messageMedia({ ...answer, parts: before })).length === 0;
  };
  messages.forEach((message, messageIndex) => {
    if (message.role !== "user") return;
    const key = rowKeys[messageIndex]!;
    const metadata = message.metadata as { stepIndex?: unknown; steer?: unknown } | undefined;
    const step = typeof metadata?.stepIndex === "number" && metadata.stepIndex > 0 ? metadata.stepIndex : undefined;
    const turnId = message.metadata?.turnId;
    const remembered = memory.get(key);
    if (remembered?.kind === "row" && !(step !== undefined && turnId !== undefined && answers.has(turnId)
      && answers.get(turnId)! > messageIndex && onlyWorkBefore(answers.get(turnId)!, stepStart(answers.get(turnId)!, step)))) return;
    if (remembered?.kind === "inline") {
      const answerIndex = answerByKey.get(remembered.answerKey);
      const sameTurn = answerIndex !== undefined && turnId !== undefined && messages[answerIndex]!.metadata?.turnId === turnId;
      // Still on its way, or taken into the answer it was sent into, it is
      // that answer's steer. Once Eve makes it the next turn, it is a row.
      if (answerIndex !== undefined && (sameTurn || message.metadata?.optimistic === true)) {
        place(messageIndex, answerIndex, sameTurn && step !== undefined ? stepStart(answerIndex, step) : messages[answerIndex]!.parts.length);
        return;
      }
      if (answerIndex !== undefined) return;
    }
    let placement: FirstPlacement = { kind: "row" };
    if (message.metadata?.optimistic === true) {
      if (metadata?.steer === true) {
        // The answer it was sent into is the last thing drawn above it.
        let previous = messageIndex - 1;
        while (rows.has(previous) || trailing.has(previous)) previous -= 1;
        if (messages[previous]?.role === "assistant") {
          place(messageIndex, previous, messages[previous]!.parts.length);
          placement = { kind: "inline", answerKey: rowKeys[previous]! };
        }
      }
    } else if (step !== undefined && turnId !== undefined && answers.has(turnId)) {
      const answerIndex = answers.get(turnId)!;
      place(messageIndex, answerIndex, stepStart(answerIndex, step));
      placement = { kind: "inline", answerKey: rowKeys[answerIndex]! };
    }
    // Only a message this tab drew while it was still being sent records its
    // place: that choice is the tab's own. A received message is placed from
    // Eve's record each time, so a replay that has not delivered its answer
    // yet cannot freeze it, and a long chat's history writes nothing.
    if (message.metadata?.optimistic === true && !memory.has(key)) memory.set(key, placement);
  });
  for (const placed of byAnswer.values()) placed.sort((left, right) => left.partIndex - right.partIndex || left.messageIndex - right.messageIndex);
  return { rows, trailing, byAnswer };
}

interface InputResponseMessage {
  readonly id: string;
  readonly partIndex: number;
  readonly question: string;
  readonly questionId: string;
  readonly text: string;
}

/**
 * Eve records a clarification answer on the assistant's tool part rather than
 * as user text. Project it as a user row after the completed question so the
 * transcript preserves the exchange without turning it into a new turn.
 */
function inputResponseMessages(message: EveMessage): readonly InputResponseMessage[] {
  const responses: InputResponseMessage[] = [];
  for (const [partIndex, part] of message.parts.entries()) {
    if (part.type !== "dynamic-tool") continue;
    const request = sanitizedInputRequest(part.toolMetadata?.eve?.inputRequest);
    const response = part.toolMetadata?.eve?.inputResponse;
    if (request?.kind !== "question" || response === undefined) continue;
    const text = describeInputResponse(request.options, response);
    if (text === undefined) continue;
    responses.push({
      id: `${message.id}:input-response:${request.requestId}`,
      partIndex,
      question: request.prompt,
      questionId: `${message.id}:input-question:${request.requestId}`,
      text
    });
  }
  return responses;
}
