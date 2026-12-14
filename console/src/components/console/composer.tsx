"use client";
import { useChatDiagnostics } from "./chat-diagnostics";
import { ComposerNotice } from "./composer-notice";
import type { ComposerDraftSnapshot } from "@/lib/composer-draft-store";
import type { ComposerFileDraft } from "./use-composer-file-draft";
import { useVoiceDictation } from "./use-voice-dictation";
import { DictationControls } from "./dictation-controls";
import type { ComposerHandoff } from "@/lib/composer-handoff";
import { isPersonalCodexLimitMessage } from "@/lib/composer-notices";

import {
  BookIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ClockIcon,
  CornerDownRightIcon,
  KeyIcon,
  MicIcon,
  PencilIcon,
  PlusIcon,
  SettingsIcon,
  TargetIcon,
  XIcon
} from "@/components/ui/icons";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  type SyntheticEvent
} from "react";
import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTools,
  type PromptInputMessage,
  type PromptInputSubmissionTiming,
  usePromptInputAttachments,
  usePromptInputController
} from "@/components/ai-elements/prompt-input";
import {
  Command,
  CommandGroup,
  CommandItem,
  CommandSeparator,
  CommandList
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Hint } from "@/components/ui/hint";
import { AttachmentCard } from "@/components/console/attachment-card";
import { Skeleton } from "@/components/ui/skeleton";

import { ProviderMark } from "@/components/console/provider-marks.generated";
import { BRAND_TILES, CodexMark } from "@/components/console/brand-icons";
import { cn } from "@/lib/utils";
import { composerColumn, composerInset } from "./chat-column";
import type { ComposerAttachment } from "@/lib/eve-chat";
import { sendFailureMessage } from "@/lib/eve-chat";
import type { ChatImageUploads } from "@/components/console/use-chat-image-uploads";
import type { ChatFileUploads } from "./use-chat-file-uploads";
import { attachmentAcceptForModel, attachmentErrorForModel, modelSupportsNativeAttachment } from "@/lib/model-attachment-capabilities";
import {
  MODEL_SELECTION_REQUIRED_MESSAGE,
  listAgents,
  modelSelectionNeedsReplacement,
  type Agent,
  type ModelInfo,
  type ModelOption,
  type Skill
} from "@/lib/console-api";
import { MAX_SOURCE_ATTACHMENT_BYTES, fitImagesForModel } from "@/lib/image-fit";
import { MAX_DRIVE_ATTACHMENT_BYTES } from "../../../../agent/lib/file-upload-contract.ts";
import { clearPendingDraftAttempt, keepPendingDraftAttempt, readPendingChatMessage } from "@/lib/pending-chat-message";
import { appendSelectedQuote } from "@/lib/selected-quote";
import { applySkillMention, matchSkills, removeSlashCommand, slashCommandAt, skillMentionAt, type SkillMention } from "@/lib/skill-mentions";
import { draggedAgent, isAgentDrag, readAgentDrag, type DraggedAgent } from "@/lib/agent-drag";
import { useToast } from "@/components/ui/toast-indicator";
import { agentAlreadyMentionedNotice, agentHandle, agentMentionAt, agentNameMentioned, applyAgentMention, matchAgents, type AgentMention } from "@/lib/agent-mentions";
import { composerNodeText, type ComposerInputElement } from "@/lib/composer-input";
import { flushSync } from "react-dom";
import { ComposerEditor } from "./composer-editor";
import { AgentMarkFor } from "./agent-mark";
import {
  MAX_QUEUED_MESSAGES,
  moveQueued,
  persistQueuedAttachments,
  queueFull,
  queuesMessage,
  steersMessage,
  type QueuedMessage
} from "@/lib/message-queue";
import type { GoalSlashCommand } from "@/lib/goal-mode-ui";
import { CHAT_COMMAND_GROUP_LABELS, matchChatCommands, type ChatCommand, type ChatCommandGroup, type ChatCommandId } from "@/lib/chat-commands";
import { ChatCommandIcon } from "./chat-command-menus";
import { usePopoverHeight } from "./use-popover-height";
import { stepHighlight, useListTop } from "./menu-highlight";
import {
  FEEDBACK_ATTACHMENT_HINT,
  FEEDBACK_COMMAND,
  FEEDBACK_COMMAND_DESCRIPTION,
  FEEDBACK_EMPTY_HINT,
  FEEDBACK_FAILED_HINT,
  FEEDBACK_NOTE_LIMIT,
  FEEDBACK_TOO_LONG_HINT,
  feedbackNote
} from "@/lib/feedback-command";

/**
 * Attachments per message. A phone photo or a retina screenshot is regularly larger
 * than the 3 MiB of image bytes eve will inline into the model's message, so an
 * oversized image is downscaled to fit rather than refused, and the cap here is
 * only on what is worth decoding in the browser at all.
 */
const MAX_ATTACHMENTS = 4;

export interface ComposerProps {
  /** Identifies whose draft this is, so a reload puts the text back in its own chat. */
  draftKey: string;
  /** Live text, files and selection retained by this chat's shell during replay. */
  draftHandoff?: RefObject<ComposerHandoff | null>;
  fileDraft?: ComposerFileDraft;
  onRetrySavedDraft?: (snapshot: ComposerDraftSnapshot) => Promise<void>;
  /** Replaces the usual prompt, for a composer talking to something else, like an agent. */
  placeholder?: string;
  /** Focuses the box when a new, empty chat opens. */
  focusOnOpen?: boolean;
  /** Cursor before a direct text send, used only to reconcile an immediate reload. */
  draftAttemptAfterStreamIndex?: number;
  acceptedDraftText?: string;
  model: ModelInfo | null;
  /** Drives the submit button between send, spinner, stop and error. */
  status: "error" | "ready" | "resuming" | "streaming" | "submitted";
  /** Prior context is loading, independently of the live connection. */
  preparingHistory?: boolean;
  /** The chat's access check is still running: the box waits for it, since the chat may be another member's. */
  sendHeld?: boolean;
  recoveryFailed?: boolean;
  error: string | null;
  /** A failed model connection blocks sending, while the draft stays editable. */
  modelConnectionBlocked?: boolean;
  /** Whether eve can no longer take a turn on this chat's session. */
  retired: boolean;
  /** Whether the next message continues a rolled-over chat in a fresh session. */
  continuing: boolean;
  /** Whether a cancel this chat asked for has gone unanswered. */
  stalled: boolean;
  /** Whether a cancel has been taken and the turn is stopping at its next checkpoint. */
  stopping?: boolean;
  /** Whether a required HITL prompt is still waiting, so the composer should wait. */
  pendingInputRequest: boolean;
  /** Whether an answer to a HITL prompt is in flight, so a second send must wait. */
  inputResponseSending?: boolean;
  /** A one-time automatic resend failed, so its exact draft belongs back here. */
  restoredSubmission?: { readonly attachments: readonly ComposerAttachment[]; readonly text: string } | null;
  retrySubmission?: { readonly attachments: readonly (ComposerAttachment | File)[]; readonly text: string } | null;
  onRetryDraftChange?: (submission: { text: string; attachments: readonly File[] }) => void;
  /** Resolves once eve has accepted the turn; rejecting restores the typed text. */
  onSend: (text: string, attachments: readonly ComposerAttachment[], draftText?: string, timing?: PromptInputSubmissionTiming, draftSnapshot?: ComposerDraftSnapshot, deliveryId?: string) => Promise<void>;
  /** Messages waiting behind the running turn, oldest first. */
  queued?: readonly QueuedMessage[];
  queuePaused?: boolean;
  onResumeQueue?: () => void;
  /** Takes a message the running turn cannot have yet, if it can be stored. */
  onQueue: (text: string, attachments: readonly ComposerAttachment[], timing?: PromptInputSubmissionTiming, draftSnapshot?: ComposerDraftSnapshot) => boolean | Promise<boolean>;
  /** Reports queue preparation from file conversion through durable saving. */
  onQueuePreparingChange?: (preparing: boolean) => void;
  /** Interrupts the running turn and resolves once eve accepts the replacement. */
  onSteer: ComposerProps["onSend"];
  /** The queued message being sent, which is past being removed or retried. */
  sendingQueued?: number | null;
  /** Drops a waiting message before its turn comes. */
  onRemoveQueued: (id: number) => void;
  /** Saves a waiting message's new position; false leaves its order unchanged. */
  onMoveQueued?: (id: number, direction: -1 | 1) => boolean;
  /** Sends a selected follow-up without consuming the current composer draft. */
  onSendQueuedNow?: (id: number) => void;
  /** Delivery or recovery already owns this chat's next request. */
  queuedSendBlocked?: boolean;
  /** Hands a queued message the chat could not send back to the queue. */
  onRetryQueued: (id: number) => void;
  onBeginQueuedEdit?: (id: number) => boolean;
  onCancelQueuedEdit?: (id: number) => boolean;
  onUpdateQueued?: (id: number, text: string, attachments: readonly ComposerAttachment[]) => Promise<void>;
  /** Re-reads an accepted-but-unconfirmed delivery without sending it again. */
  onReconcileDelivery?: () => void;
  /** Discards an unresolved delivery so later messages can be sent. */
  onDismissUnconfirmedDelivery?: () => void;
  /** Labels the recovery action when the uncertain delivery was a question answer. */
  unconfirmedDeliveryActionLabel?: string;
  /** The delivery re-read is in progress. */
  reconcilingDelivery?: boolean;
  onStop: () => void;
  /** Saves the model the next turn should run on, for this member. */
  onChooseModel: (model: string) => void;
  /** Saves how hard this member's personal Codex model thinks. */
  onChooseReasoningEffort?: (effort: string) => void;
  /** Opens the Codex connect surface when Personal is picked unlinked. */
  onConnectPersonal?: (provider?: "codex" | "claude") => void;
  /** Opens the provider's API-key surface when its row is picked keyless. */
  onConnectByok?: (provider: "openai" | "anthropic" | "openrouter") => void;
  /** Opens the model settings page from the model picker. */
  onOpenModelSettings?: () => void;
  /** The org's skills, offered by the composer's `/` menu. */
  skills?: readonly Skill[];
  /**
   * Owns compose-time image uploads when the chat opts in: accepted images
   * preview instantly and upload in the background instead of blocking the
   * attach gesture, and a send reuses their stored result.
   */
  imageUploads?: ChatImageUploads;
  generalUploads?: ChatFileUploads;
  /** Built-in slash actions are separate from skill mentions and never enter the draft. */
  goalCommands?: readonly GoalSlashCommand[];
  onGoalCommand?: (command: GoalSlashCommand) => void;
  /**
   * Takes the note a `/feedback` draft carries. Given, the command is offered
   * and the chat answers it here instead of sending it to the model.
   */
  onFeedback?: (note: string) => Promise<void>;
  /** The chat's own `/` commands, which act in the console rather than becoming a turn. */
  chatCommands?: readonly ChatCommand[];
  onChatCommand?: (command: ChatCommand) => void;
  /** Hears which chat commands the `/` menu opened on, so what they show can load early. */
  onChatCommandsShown?: (ids: readonly ChatCommandId[]) => void;
  /** A picker a command opened, drawn where the `/` menu was. */
  commandPanel?: ReactNode;
  /** A selected answer excerpt to add to this draft. */
  selectedQuote?: { id: number; text: string; focus: boolean };
  /** Opens the model picker from outside it, as the workspace's model notices do. */
  modelPickerRequest?: ModelPickerRequest | null;
  /** Acknowledges that a selected quote has reached this draft. */
  onSelectedQuoteHandled?: (id: number) => void;
  /** Given, files dropped anywhere in a region of the page attach here. */
  fileDrop?: ComposerFileDrop;
}

export interface ComposerFileDrop {
  /** Where a drop attaches; null while nothing should take one. */
  region: () => Element | null;
  /** Hears whether files are being dragged over the region. */
  onDragChange: (dragging: boolean) => void;
  /** Hears which agent, if any, is being dragged over the region to be mentioned. */
  onAgentDragChange?: (agent: DraggedAgent | null) => void;
}

const STEERING_PENDING_HINT = "Sent. Puffle picks it up as soon as it can.";
const STEERING_REJECTED_HINT = "Could not send that. Your message is ready to retry.";
const QUEUE_FULL_HINT = `Up to ${MAX_QUEUED_MESSAGES} messages can wait behind a turn.`;
const PENDING_INPUT_REQUEST_HINT = "Puffle is waiting for a response above before you can send a new message.";
const STOPPING_HINT = "Stopping. Puffle finishes the step it is on first, and then this turn ends.";
const STALLED_HINT =
  "eve took the cancel but this turn has not ended, so nothing is running it any more. Your next message keeps this chat going.";
const RETIRED_HINT =
  "This chat's session ended without finishing. Your next message continues the chat in a fresh session.";

function queuedHint(count: number): string {
  return count === 1
    ? "1 message is waiting, and it sends as soon as this turn ends."
    : `${count} messages are waiting, and they send in order as soon as this turn ends.`;
}

/**
 * The message composer, AI Elements' `PromptInput` in its own styling: an
 * auto-growing textarea, enter to send with shift for a newline, and a submit
 * button that follows eve's status and becomes a stop button mid-turn.
 *
 * Enter while Puffle is answering asks eve to steer the running turn: eve
 * takes the message mid-turn when it still can and follows up when it cannot.
 * Cmd/ctrl+enter queues a follow-up, and the queue empties in order once the
 * turn ends.
 *
 * It runs against `PromptInputProvider` rather than the uncontrolled form so a
 * send that fails leaves the typed text in the box to retry.
 *
 * Images are attached, dropped on the chat or pasted straight into it, and
 * ride the same turn as the text: `PromptInput` has already turned each one into
 * a data url by the time this submits, which is the form eve carries to the
 * model and the form the transcript can render on replay.
 */
export function Composer({
  draftKey,
  draftHandoff,
  fileDraft,
  onRetrySavedDraft,
  draftAttemptAfterStreamIndex,
  acceptedDraftText,
  model,
  status,
  preparingHistory = false,
  sendHeld = false,
  recoveryFailed = false,
  error,
  modelConnectionBlocked = false,
  retired,
  continuing,
  stalled,
  stopping = false,
  pendingInputRequest,
  inputResponseSending = false,
  restoredSubmission = null,
  retrySubmission = null,
  onRetryDraftChange,
  onSend,
  onSteer,
  queued = [],
  queuePaused = false,
  onResumeQueue,
  sendingQueued = null,
  onQueue,
  onQueuePreparingChange,
  onRemoveQueued,
  onMoveQueued,
  onSendQueuedNow,
  queuedSendBlocked = false,
  onReconcileDelivery,
  onDismissUnconfirmedDelivery,
  unconfirmedDeliveryActionLabel,
  onRetryQueued,
  onBeginQueuedEdit,
  onCancelQueuedEdit,
  onUpdateQueued,
  reconcilingDelivery = false,
  onStop,
  onChooseModel,
  onChooseReasoningEffort = () => undefined,
  onConnectPersonal = () => undefined,
  onConnectByok = () => undefined,
  onOpenModelSettings = () => undefined,
  skills = [],
  imageUploads,
  generalUploads,
  goalCommands = [],
  onGoalCommand,
  onFeedback,
  chatCommands = NO_CHAT_COMMANDS,
  onChatCommand,
  onChatCommandsShown,
  commandPanel,
  selectedQuote,
  onSelectedQuoteHandled,
  fileDrop,
  modelPickerRequest = null,
  placeholder,
  focusOnOpen = false
}: ComposerProps) {
  // A send that failed leaves its text in the box to retry, which is worth
  // nothing if the reload that follows a server coming back throws it away.
  const [handoff] = useState(() => draftHandoff?.current?.draftKey === draftKey ? draftHandoff.current : null);
  const handoffFilesReleased = useRef(false);
  const [draft] = useState(() => handoff?.text ?? readDraft(draftKey));
  const [draftImages] = useState(() => handoff?.files ?? readDraftImages(draftKey));
  const [retryRestored, setRetryRestored] = useState(false);
  const providerKey = fileDraft?.composerIdentity ?? "legacy-composer";
  const [restoredProvider, setRestoredProvider] = useState<string | null>(null);
  const [ordinaryRestored, setOrdinaryRestored] = useState(false);
  const [draftCheckpointPending, setDraftCheckpointPending] = useState(false);
  const handleRestored = useCallback(() => {
    if (!handoffFilesReleased.current) {
      handoffFilesReleased.current = true;
      handoff?.releaseFiles?.();
    }
    setRestoredProvider(providerKey);
    setOrdinaryRestored(true);
    if (retrySubmission !== null) setRetryRestored(true);
  }, [handoff, providerKey, retrySubmission]);
  const preserveEmptyDraft = useRef(false);
  const restoredDraft = handoff ?? fileDraft?.initial;
  const restoredFiles = fileDraft?.exists ? restoredDraft?.files ?? [] : draftImages;
  const initialText = fileDraft?.exists ? restoredDraft?.text ?? "" : draft;
  const [attachError, setAttachError] = useState<string | null>(handoff?.notice ?? null);
  const [attachedQuote, setAttachedQuote] = useState(() => handoff === null ? readDraftQuote(draftKey) : handoff.quote);
  const initialQuote = useRef(attachedQuote);
  useEffect(() => {
    const key = draftQuoteStorageKey(draftKey);
    try {
      if (attachedQuote === null) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, JSON.stringify({ text: attachedQuote.text }));
    } catch {
      // Keep the mounted draft usable, but do not restore an older cached quote.
      try { window.sessionStorage.removeItem(key); } catch { /* Browser storage may be disabled. */ }
    }
  }, [attachedQuote, draftKey]);
  const textareaRef = useRef<ComposerInputElement>(null);
  useLayoutEffect(() => {
    const input = textareaRef.current;
    const selection = handoff?.selection;
    if (input === null || selection === undefined || restoredProvider !== providerKey) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(selection.start, selection.end, selection.direction);
    input.scrollTop = selection.scrollTop;
  }, [handoff, providerKey, restoredProvider]);
  // Autofocus a new chat, except on touch screens.
  useEffect(() => {
    if (!focusOnOpen || window.matchMedia("(pointer: coarse)").matches) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [focusOnOpen, draftKey, fileDraft?.restoring]);
  const visibleQueued = queued;
  const [ownPickerRequest, setOwnPickerRequest] = useState<ModelPickerRequest | null>(null);
  const changeModel = useCallback(() => setOwnPickerRequest({ at: performance.now(), page: "lanes" }), []);
  const pickerRequest = (ownPickerRequest?.at ?? -1) > (modelPickerRequest?.at ?? -1) ? ownPickerRequest : modelPickerRequest;
  const blocked = error !== null || retired || stalled;
  // Closing a notice hides that message only: a different one, or the same one
  // coming back after it cleared, shows again.
  const blockedMessage = blocked ? error ?? (stalled ? STALLED_HINT : RETIRED_HINT) : null;
  const [dismissedMessage, setDismissedMessage] = useState<string | null>(null);
  useEffect(() => setDismissedMessage(null), [blockedMessage]);
  const hint = blocked
    ? null
    : status === "submitted" || status === "streaming"
      ? stopping ? STOPPING_HINT : visibleQueued.length === 0 ? null : queuedHint(visibleQueued.length)
      : continuing
        ? RETIRED_HINT
        : pendingInputRequest
          ? PENDING_INPUT_REQUEST_HINT
          : null;

  const handleAttachError = useCallback((message: string | null) => {
    queueMicrotask(() => {
      setAttachError(message);
    });
  }, []);

  const editingMessage = onUpdateQueued !== undefined && onCancelQueuedEdit !== undefined
    ? queued.find((message) => message.editing === true) : undefined;
  const formProps: ComposerFormProps = {
    placeholder, attachedQuote, draftAttemptAfterStreamIndex, draftKey, preserveEmptyDraft, model, modelConnectionBlocked,
    modelPickerRequest: pickerRequest, onAttachError: handleAttachError, onChooseModel, onChooseReasoningEffort,
    onConnectPersonal, onConnectByok, onOpenModelSettings, goalCommands, onGoalCommand, onFeedback, chatCommands, onChatCommand, onChatCommandsShown, commandPanel, fileDrop, onQueue, onQueuePreparingChange, onSend, onSteer,
    onStop, queued, sendingQueued, pendingInputRequest, imageUploads, generalUploads, inputResponseSending,
    retired, skills, status, preparingHistory, sendHeld, recoveryFailed, textareaRef,
    onRemoveQuote: () => setAttachedQuote(null),
    onRestoreQuote: (quote) => setAttachedQuote((current) => current ?? quote),
    onSentQuote: (id) => setAttachedQuote((current) => current?.id === id ? null : current)
  };

  return (
    <TooltipProvider delayDuration={500}>
      <div data-chat-composer className={cn("composer-shell relative shrink-0 pb-[max(8px,env(safe-area-inset-bottom))] md:pb-6", composerColumn)}>
      <PromptInputProvider key={providerKey} initialInput={initialText}>
        <RestoredSubmissionReceiver
          ready={!fileDraft?.restoring}
          attachments={fileDraft?.exists ? restoredFiles : retrySubmission?.attachments ?? restoredSubmission?.attachments ?? restoredFiles}
          imageUploads={imageUploads}
          generalUploads={generalUploads}
          model={model}
          text={fileDraft?.exists ? restoredDraft?.text ?? "" : retrySubmission?.text ?? restoredSubmission?.text}
          once={retrySubmission !== null || fileDraft !== undefined}
          onRestored={handleRestored}
        />
        {draftHandoff !== undefined && (
          <DraftHandoffKeeper draftKey={draftKey} handoff={draftHandoff} ready={restoredProvider === providerKey} quote={attachedQuote} notice={attachError} input={textareaRef} imageUploads={imageUploads} generalUploads={generalUploads} />
        )}
        <OrdinaryDraftCheckpoint active={editingMessage !== undefined && ordinaryRestored}
          draftKey={draftKey} onPendingChange={setDraftCheckpointPending} onError={handleAttachError} />
        {retrySubmission !== null && onRetryDraftChange !== undefined && !fileDraft?.exists ? (
          <RetryDraftKeeper
            onChange={onRetryDraftChange}
            ready={retryRestored}
            preserveEmpty={preserveEmptyDraft}
          />
        ) : null}
        <AcceptedDraftReceiver
          draftKey={draftKey}
          initialDraft={draft}
          acceptedText={acceptedDraftText}
          quoteChanged={attachedQuote !== initialQuote.current || selectedQuote !== undefined}
          onAccepted={() => setAttachedQuote(null)}
        />
        <SelectedQuoteReceiver
          onHandled={onSelectedQuoteHandled}
          onReceive={setAttachedQuote}
          quote={selectedQuote}
          textareaRef={textareaRef}
        />
        {fileDraft !== undefined && fileDraft.rejected.length > 0 && (
          <ul aria-label="Unsent messages" className="mb-2 space-y-2">
            {fileDraft.rejected.map(saved => (
              <li key={saved.deliveryId} className="rounded-lg border px-3 py-2 text-caption">
                <p className="font-medium">{saved.status === "pending" ? "This agent request could not be confirmed. Retrying checks the same request without starting a duplicate." : "This message was not sent."}</p>
                <p className="line-clamp-3 whitespace-pre-wrap">{saved.snapshot.text}</p>
                {saved.snapshot.files.length > 0 && <p>{saved.snapshot.files.map(file => file.name).join(", ")}</p>}
                {onRetrySavedDraft !== undefined && <button
                  type="button"
                  className="mt-1 font-medium underline underline-offset-2"
                  disabled={sendHeld || status === "submitted" || status === "streaming" || status === "resuming" || pendingInputRequest}
                  onClick={() => { void onRetrySavedDraft(saved.snapshot).catch(() => undefined); }}
                >Retry message</button>}
              </li>
            ))}
          </ul>
        )}
        {editingMessage === undefined && <QueuedMessages
          label="Queued messages"
          messages={visibleQueued}
          onRemove={onRemoveQueued}
          onMove={onMoveQueued}
          onSendNow={onSendQueuedNow}
          sendNowDisabled={queuedSendBlocked || stopping || sendingQueued !== null || pendingInputRequest || inputResponseSending || status === "resuming" || retired}
          onRetry={onRetryQueued}
          sending={sendingQueued}
          onEdit={onUpdateQueued !== undefined && onCancelQueuedEdit !== undefined ? onBeginQueuedEdit : undefined}
          paused={queuePaused}
          onResume={onResumeQueue}
          stopping={stopping}
        />}
        {/* Everything the member needs to read sits just above the input, so the
            input and its model picker never move when a message comes or goes. */}
        {fileDraft?.error && <div role="alert" className="mb-2 text-caption text-amber-700 dark:text-amber-400"><p>{fileDraft.error}</p>{fileDraft.canRetrySave && <button type="button" className="font-medium underline underline-offset-2" onClick={fileDraft.retrySave}>Retry saving draft</button>}</div>}
        {attachError !== null ? (
          <ComposerNotice onDismiss={() => setAttachError(null)}>{attachError}</ComposerNotice>
        ) : null}
        {blockedMessage !== null && blockedMessage !== dismissedMessage ? (
          <ComposerNotice
            actions={[
              ...(error !== null && isPersonalCodexLimitMessage(error)
                ? [{ label: "Change model", onClick: changeModel }]
                : []),
              ...(onReconcileDelivery !== undefined
                ? [{
                    disabled: reconcilingDelivery,
                    label: reconcilingDelivery ? "Checking delivery..." : "Check delivery",
                    onClick: onReconcileDelivery
                  }]
                : []),
              ...(onReconcileDelivery !== undefined && onDismissUnconfirmedDelivery !== undefined
                ? [{
                    disabled: reconcilingDelivery,
                    label: unconfirmedDeliveryActionLabel ?? "Dismiss uncertain send",
                    onClick: onDismissUnconfirmedDelivery
                  }]
                : [])
            ]}
            onDismiss={() => setDismissedMessage(blockedMessage)}
            tone={error !== null
              ? isPersonalCodexLimitMessage(error) ? "warning" : "error"
              : stalled ? "warning" : "info"}
          >
            {blockedMessage}
          </ComposerNotice>
        ) : null}
        {editingMessage === undefined && <ComposerForm {...formProps}
          fileDraft={fileDraft} filesRestored={restoredProvider === providerKey} />}
      </PromptInputProvider>
      {editingMessage !== undefined && onUpdateQueued !== undefined && onCancelQueuedEdit !== undefined && (
        <QueuedMessageEditor key={editingMessage.id} message={editingMessage} formProps={formProps}
          preparingDraft={draftCheckpointPending}
          stopping={stopping}
          onUpdate={onUpdateQueued} onCancel={onCancelQueuedEdit} />
      )}
      {/* Status under the composer is announced, not drawn: the chat itself
          shows the queue, the stop and the open question. */}
      {hint !== null && editingMessage === undefined ? (
        <p aria-live="polite" className="sr-only">{hint}</p>
      ) : null}
    </div>
    </TooltipProvider>
  );
}

/** Anything a press inside the composer should reach on its own terms. */
const COMPOSER_CONTROLS =
  "button, a[href], input, textarea, select, label, video, audio, [role='button'], [role='menuitem'], [role='option'], [role='combobox'], [contenteditable='true']";

/**
 * A press on the composer's empty space types into it, as the whole box reads
 * as one field. Controls keep their own behavior, displayed text such as a
 * quote or a file name stays selectable, and menus portalled out of the box
 * are not inside it, so they are left alone too.
 */
function focusComposerFromEmptySpace(
  event: ReactMouseEvent<HTMLFormElement>,
  textarea: ComposerInputElement | null
) {
  if (event.button !== 0 || textarea === null || textarea.disabled) return;
  const target = event.target as Element;
  if (!event.currentTarget.contains(target) || target.closest(COMPOSER_CONTROLS) || holdsText(target)) return;
  // Keeping the press from moving focus elsewhere first avoids a blur flicker.
  event.preventDefault();
  if (document.activeElement === textarea) return;
  textarea.focus();
  const end = textarea.value.length;
  textarea.setSelectionRange(end, end);
}

/** A press lands on text when the element under it has visible text of its own. */
function holdsText(element: Element): boolean {
  return Array.from(element.childNodes).some(
    (node) => node.nodeType === 3 && (node.textContent ?? "").trim().length > 0
  );
}

/**
 * A request to open the model picker from outside it: on the lanes, to leave
 * the model in use, or on the page of the model in use, to pick a sibling.
 */
export interface ModelPickerRequest {
  at: number;
  page: "lanes" | "current";
}

interface ComposerFormProps {
  modelConnectionBlocked: boolean;
  fileDraft?: ComposerFileDraft;
  filesRestored?: boolean;
  queueEdit?: { pending: boolean; preparingFiles: boolean; onPendingChange: (pending: boolean) => void; onCancel: () => void };
  prepareFiles?: (files: File[]) => Promise<File[]>;
  placeholder?: string;
  fileDrop: ComposerProps["fileDrop"];
  preserveEmptyDraft: RefObject<boolean>;
  attachedQuote: { id: number; text: string } | null;
  draftAttemptAfterStreamIndex: ComposerProps["draftAttemptAfterStreamIndex"];
  draftKey: string;
  model: ModelInfo | null;
  /** Opens the model picker from outside it, as a notice's "Change model" does. */
  modelPickerRequest: ModelPickerRequest | null;
  onAttachError: (message: string | null) => void;
  onChooseModel: ComposerProps["onChooseModel"];
  onChooseReasoningEffort: (effort: string) => void;
  onConnectPersonal: (provider?: "codex" | "claude") => void;
  onConnectByok: (provider: "openai" | "anthropic" | "openrouter") => void;
  onOpenModelSettings: () => void;
  goalCommands: readonly GoalSlashCommand[];
  onGoalCommand: ComposerProps["onGoalCommand"];
  onFeedback: ComposerProps["onFeedback"];
  chatCommands?: readonly ChatCommand[];
  onChatCommand?: ComposerProps["onChatCommand"];
  onChatCommandsShown?: ComposerProps["onChatCommandsShown"];
  commandPanel?: ReactNode;
  imageUploads: ComposerProps["imageUploads"];
  generalUploads: ComposerProps["generalUploads"];
  onQueue: ComposerProps["onQueue"];
  onQueuePreparingChange: ComposerProps["onQueuePreparingChange"];
  onSend: ComposerProps["onSend"];
  onSteer: ComposerProps["onSteer"];
  onStop: () => void;
  onRemoveQuote: () => void;
  onRestoreQuote: (quote: { id: number; text: string }) => void;
  onSentQuote: (id: number) => void;
  pendingInputRequest: boolean;
  inputResponseSending: boolean;
  queued: readonly QueuedMessage[];
  retired: boolean;
  sendingQueued: number | null;
  skills: readonly Skill[];
  status: ComposerProps["status"];
  preparingHistory?: boolean;
  sendHeld: boolean;
  recoveryFailed?: boolean;
  textareaRef: RefObject<ComposerInputElement | null>;
}

interface FailedComposerSubmission {
  readonly attachmentIds: readonly string[];
  readonly detached: boolean;
  readonly files: File[];
  readonly quote: { id: number; text: string } | null;
  readonly text: string;
}

function attachmentUploadLane(file: File, model: ModelInfo | null | undefined, images?: ChatImageUploads, general?: ChatFileUploads) {
  const restored = restoredAttachmentForFile(file);
  if (restored?.generalFileUpload !== undefined || restored?.storedGeneralFile !== undefined || restored?.storedDriveFile !== undefined) return general;
  const managedLane = managedFileUploadLanes.get(file);
  if (managedLane === "images") return images;
  if (managedLane === "general") return general;
  if (file.size > MAX_SOURCE_ATTACHMENT_BYTES) return general;
  if (file.type.startsWith("image/")) return images;
  return file.type === "application/pdf" && modelSupportsNativeAttachment(model ?? null, file.type) ? undefined : general;
}

const restoredFileAttachments = new WeakMap<File, ComposerAttachment>();
const managedFileUploadLanes = new WeakMap<File, "images" | "general">();

export function restoredAttachmentForFile(file: File): ComposerAttachment | undefined {
  return restoredFileAttachments.get(file);
}

function composerAttachmentFile(attachment: ComposerAttachment): File {
  // General uploads retain their browser File without a data URL. Returning
  // that source preserves the bytes when a refused send remounts the composer.
  if (attachment.file instanceof File) {
    restoredFileAttachments.set(attachment.file, attachment);
    return attachment.file;
  }
  const comma = attachment.url.indexOf(",");
  const header = attachment.url.slice(0, comma);
  const encoded = attachment.url.slice(comma + 1);
  const content = header.endsWith(";base64")
    ? Uint8Array.from(window.atob(encoded), (character) => character.charCodeAt(0))
    : decodeURIComponent(encoded);
  const file = new File([content], attachment.filename ?? "", { type: attachment.mediaType });
  restoredFileAttachments.set(file, attachment);
  return file;
}

/** Restores a refused automatic resend into the ordinary editable composer. */
function RestoredSubmissionReceiver({
  attachments: restoredAttachments,
  imageUploads,
  generalUploads,
  model,
  text,
  ready = true,
  once = false,
  onRestored
}: {
  readonly attachments: readonly (ComposerAttachment | File)[];
  readonly imageUploads?: ChatImageUploads;
  readonly generalUploads?: ChatFileUploads;
  readonly model?: ModelInfo | null;
  readonly text?: string;
  readonly ready?: boolean;
  readonly once?: boolean;
  readonly onRestored?: () => void;
}) {
  const { attachments, textInput } = usePromptInputController();
  const addAttachments = attachments.add;
  const addManaged = attachments.addManaged;
  const setInput = textInput.setInput;
  const restoredAttachmentSet = JSON.stringify(restoredAttachments);
  const appliedAttachmentSet = useRef<string | null>(null);
  const appliedOnce = useRef(false);

  useEffect(() => {
    // Accepting a retry clears its prop. That must not re-enable the older
    // reload copy, which may include files removed before the accepted send.
    if (!ready || appliedOnce.current) return;
    if (text !== undefined) setInput(text);
    if (
      restoredAttachments.length > 0
      && appliedAttachmentSet.current !== restoredAttachmentSet
    ) {
      appliedAttachmentSet.current = restoredAttachmentSet;
      const files = restoredAttachments.map((attachment) => attachment instanceof File
        ? attachment : composerAttachmentFile(attachment));
      // Restored image Files come back through the managed path so the new
      // provider ids reuse the prepared result and stored upload the refused
      // send already produced, rather than posting the bytes again.
      const images = addManaged !== undefined
        ? files.filter((file) => attachmentUploadLane(file, model, imageUploads, generalUploads) !== undefined)
        : [];
      const rest = files.filter((file) => !images.includes(file));
      if (images.length > 0 && addManaged !== undefined) {
        for (const entry of addManaged(images, { maxFiles: MAX_ATTACHMENTS })) {
          const lane = attachmentUploadLane(entry.file, model, imageUploads, generalUploads);
          if (lane === imageUploads) managedFileUploadLanes.set(entry.file, "images");
          else if (lane === generalUploads) managedFileUploadLanes.set(entry.file, "general");
          if (lane === imageUploads) imageUploads?.attach(entry.id, entry.file);
          else if (lane === generalUploads) generalUploads?.attach(entry.id, entry.file, restoredAttachmentForFile(entry.file));
        }
      }
      if (rest.length > 0) addAttachments(rest);
    }
    if (once) appliedOnce.current = true;
    onRestored?.();
  }, [addAttachments, addManaged, imageUploads, generalUploads, model, onRestored, once, ready, restoredAttachments, restoredAttachmentSet, setInput, text]);

  return null;
}

/** Keeps the recovered copy current when its owner edits or removes a file. */
function RetryDraftKeeper({
  onChange,
  ready,
  preserveEmpty
}: {
  readonly onChange: (submission: { text: string; attachments: readonly File[] }) => void;
  readonly ready: boolean;
  readonly preserveEmpty: RefObject<boolean>;
}) {
  const { attachments, textInput } = usePromptInputController();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const files = attachments.files;
  const text = textInput.value;

  useEffect(() => {
    // Clearing a dispatched input is not an edit to its recovery copy.
    if (!ready || (text.length === 0 && preserveEmpty.current)) return;
    onChangeRef.current({ text, attachments: files.flatMap((file) => {
      const source = attachments.sourceFile?.(file.id);
      return source === undefined ? [] : [source];
    }) });
  }, [files, preserveEmpty, ready, text]);

  return null;
}

/**
 * Clears the visible draft as soon as its request is dispatched. The transcript
 * already renders the optimistic user message at that point, so waiting for
 * eve's later `turn.started` event showed the same words twice. A rejected
 * dispatch restores the text, preserving the retry behaviour of the composer.
 */
function ComposerForm({
  fileDraft,
  filesRestored = false,
  attachedQuote,
  draftAttemptAfterStreamIndex,
  draftKey,
  preserveEmptyDraft,
  model,
  modelConnectionBlocked,
  modelPickerRequest,
  onAttachError,
  onChooseModel,
  onChooseReasoningEffort,
  onConnectPersonal,
  onConnectByok,
  onOpenModelSettings,
  goalCommands,
  onGoalCommand,
  onFeedback,
  chatCommands = NO_CHAT_COMMANDS,
  onChatCommand,
  onChatCommandsShown,
  commandPanel,
  fileDrop,
  imageUploads,
  generalUploads,
  onQueue,
  onQueuePreparingChange,
  onSend,
  onSteer,
  onStop,
  onRemoveQuote,
  onRestoreQuote,
  onSentQuote,
  pendingInputRequest,
  inputResponseSending,
  queued,
  retired,
  sendingQueued,
  skills,
  status,
  preparingHistory = false,
  sendHeld,
  recoveryFailed = false,
  textareaRef,
  placeholder,
  queueEdit,
  prepareFiles
}: ComposerFormProps) {
  const attachmentAccept = attachmentAcceptForModel(model);
  const { attachments, textInput } = usePromptInputController();
  const agentMenu = useAgentMenu({ textareaRef, textInput });
  const skillMenu = useSkillMenu({
    skills,
    goalCommands,
    onGoalCommand,
    chatCommands,
    onChatCommand,
    onChatCommandsShown,
    onInserted: agentMenu.onChange,
    feedbackOffered: onFeedback !== undefined,
    textareaRef,
    textInput
  });
  useAgentDrop({ fileDrop, textareaRef, textInput });
  const [activeSteeringSubmissions, setActiveSteeringSubmissions] = useState(0);
  const [failedSubmissions, setFailedSubmissions] = useState<readonly FailedComposerSubmission[]>([]);
  const [savingForReplay, setSavingForReplay] = useState(false);
  useEffect(() => {
    const form = textareaRef.current?.form;
    if (form === null || form === undefined) return;
    const settled = () => setSavingForReplay(false);
    form.addEventListener("prompt-input:settled", settled);
    return () => form.removeEventListener("prompt-input:settled", settled);
  }, [textareaRef]);
  const diagnostics = useChatDiagnostics("ComposerForm", {
    activeSteeringSubmissions, failedSubmissions: failedSubmissions.length, status
  });
  const draftVersion = useRef({ text: textInput.value, revision: 0 });
  if (draftVersion.current.text !== textInput.value) {
    draftVersion.current = { text: textInput.value, revision: draftVersion.current.revision + 1 };
  }
  const activeSteeringSubmissionCount = useRef(0);
  const ordinaryDispatching = useRef(false);
  /**
   * The button a queue gesture submits the form through. The gesture cannot be
   * remembered in a ref between the keystroke and the submission, because the
   * form's own submit awaits attachment conversion first and a keystroke in
   * that window would rewrite the gesture of the submission already under way.
   * A submitter travels with its own submit event instead, so the submission
   * that reads it is always the one that asked to wait.
   */
  const queueSubmitter = useRef<HTMLButtonElement>(null);
  /** Marks the one keyboard gesture that deliberately steers a running turn. */
  const steerSubmitter = useRef<HTMLButtonElement>(null);
  /**
   * A queued message being sent counts as a turn running, including the moment
   * before eve reports one: that send has the chat, so a message typed into
   * this window belongs in the queue behind it rather than in a send the
   * workspace can only refuse.
   */
  const running = status === "submitted" || status === "streaming" || sendingQueued !== null;
  const resuming = status === "resuming";
  // A draft still restoring holds the box still instead of greying it out.
  const restoringDraft = fileDraft?.restoring === true;
  const inputBlocked = pendingInputRequest || inputResponseSending;
  const composerBlocked = inputBlocked || restoringDraft;
  const dictation = useVoiceDictation({ disabled: composerBlocked || resuming, draftKey, textInput, textareaRef });
  /**
   * Accepted images attach instantly and upload while the member types: the
   * callback only names which files take that path (a file the model cannot
   * accept is refused instead of silently dropped), and the adopted provider
   * ids register with the upload controller once attached.
   */
  const managedImages = useCallback((files: File[]): File[] => {
    const accepted: File[] = [];
    for (const file of files) {
      const message = file.size > MAX_SOURCE_ATTACHMENT_BYTES ? null : attachmentErrorForModel(model, file.type);
      if (message !== null) {
        onAttachError(message);
        continue;
      }
      accepted.push(file);
    }
    return accepted;
  }, [model, onAttachError]);
  const onManagedAttached = useCallback((entries: readonly { id: string; file: File; url: string }[]) => {
    for (const entry of entries) {
      const lane = attachmentUploadLane(entry.file, model, imageUploads, generalUploads);
      if (lane === imageUploads) managedFileUploadLanes.set(entry.file, "images");
      else if (lane === generalUploads) managedFileUploadLanes.set(entry.file, "general");
      if (lane === imageUploads) imageUploads?.attach(entry.id, entry.file);
      else if (lane === generalUploads) generalUploads?.attach(entry.id, entry.file);
    }
  }, [generalUploads, imageUploads, model]);
  /**
   * The chat as it is when a submission actually runs, not as it was when the
   * form began handling it: attachment conversion can outlast the turn that
   * was running, and steering off a stale reading would cancel whichever turn
   * has started since instead of the one the user meant to interrupt.
   */
  const chat = useRef({ inputResponseSending, modelConnectionBlocked, pendingInputRequest, queued, resuming, retired, running, sendHeld, sendingQueued });
  useLayoutEffect(() => {
    chat.current = { inputResponseSending, modelConnectionBlocked, pendingInputRequest, queued, resuming, retired, running, sendHeld, sendingQueued };
  }, [inputResponseSending, modelConnectionBlocked, pendingInputRequest, queued, resuming, retired, running, sendHeld, sendingQueued]);
  /**
   * A message sent while the chat's access is still being checked waits for
   * that check rather than being dropped. Declared after the effect above, so
   * the submission resumes against the chat as it is once access is known.
   */
  const [waitingForAccess, setWaitingForAccess] = useState(false);
  const accessWaiters = useRef<{ resolve: () => void; reject: (cause: Error) => void }[]>([]);
  useLayoutEffect(() => {
    if (sendHeld) return;
    const waiting = accessWaiters.current;
    accessWaiters.current = [];
    for (const waiter of waiting) waiter.resolve();
  }, [sendHeld]);
  useEffect(() => () => {
    // A chat that turns out to be read-only unmounts this composer: nothing is sent.
    const waiting = accessWaiters.current;
    accessWaiters.current = [];
    for (const waiter of waiting) waiter.reject(new Error("the chat closed before it could take this message"));
  }, []);

  useEffect(() => {
    const failedSubmission = failedSubmissions[0];
    if (failedSubmission === undefined) return;
    if (failedSubmission.detached) {
      if (
        activeSteeringSubmissions > 0
        || textInput.value.length > 0
        || attachments.files.length > 0
        || attachedQuote !== null
      ) return;
      textInput.setInput(failedSubmission.text);
      const restoredImages = attachments.addManaged !== undefined
        ? failedSubmission.files.filter((file) => attachmentUploadLane(file, model, imageUploads, generalUploads) !== undefined)
        : [];
      const restoredRest = failedSubmission.files.filter((file) => !restoredImages.includes(file));
      if (restoredImages.length > 0 && attachments.addManaged !== undefined) {
        for (const entry of attachments.addManaged(restoredImages, { maxFiles: MAX_ATTACHMENTS })) {
          const lane = attachmentUploadLane(entry.file, model, imageUploads, generalUploads);
          if (lane === imageUploads) managedFileUploadLanes.set(entry.file, "images");
          else if (lane === generalUploads) managedFileUploadLanes.set(entry.file, "general");
          if (lane === imageUploads) imageUploads?.attach(entry.id, entry.file);
          else if (lane === generalUploads) generalUploads?.attach(entry.id, entry.file, restoredAttachmentForFile(entry.file));
        }
      }
      if (restoredRest.length > 0) attachments.add(restoredRest);
      if (failedSubmission.quote !== null) onRestoreQuote(failedSubmission.quote);
      setFailedSubmissions((current) => current.slice(1));
      return;
    }
    const failedIds = new Set(failedSubmission.attachmentIds);
    const hasNewerAttachments = attachments.files.some((file) => !failedIds.has(file.id));
    if (textInput.value.length === 0 && !hasNewerAttachments) {
      // Nothing has replaced the rejected draft, so put its text back beside
      // the attachments that never left the provider.
      textInput.setInput(failedSubmission.text);
    } else {
      // A newer draft already owns the composer. Keep its text and attachments,
      // and remove only the rejected turn's attachments so they cannot hitch a ride
      // on the next message.
      for (const id of failedSubmission.attachmentIds) attachments.remove(id);
    }
    setFailedSubmissions((current) => current.slice(1));
  }, [
    activeSteeringSubmissions,
    attachedQuote,
    attachments,
    failedSubmissions,
    imageUploads,
    generalUploads,
    model,
    onRestoreQuote,
    textInput
  ]);

  const submit = useCallback(
    async ({ text, files, timing }: PromptInputMessage, event: FormEvent<HTMLFormElement>) => {
      if (dictation.isActive()) throw new Error("Stop voice dictation before sending.");
      if (fileDraft?.restoring) throw new Error("the saved draft is still being restored");
      // Throwing keeps the typed text in the box until the chat can take it.
      if (chat.current.sendHeld) {
        // One waiting message at a time; another Enter keeps its text in the box.
        if (accessWaiters.current.length > 0) throw new Error("a message is already waiting for this chat");
        setWaitingForAccess(true);
        try {
          await new Promise<void>((resolve, reject) => { accessWaiters.current.push({ resolve, reject }); });
        } finally {
          setWaitingForAccess(false);
        }
      }
      // Keyboard shortcuts submit through hidden buttons so the async form
      // handler receives the intent that belongs to this exact submission.
      const submittedRevision = draftVersion.current.text === text ? draftVersion.current.revision : null;
      const queueing = (event.nativeEvent as SubmitEvent).submitter === queueSubmitter.current;
      const steering = (event.nativeEvent as SubmitEvent).submitter === steerSubmitter.current;
      const {
        pendingInputRequest: awaitingReply,
        inputResponseSending: respondingToInput,
        queued: waiting,
        resuming: sessionResuming,
        retired: sessionRetired,
        running: turnRunning,
        sendingQueued: queuedSendInFlight
      } = chat.current;
      const trimmed = text.trim();
      const outgoingText = attachedQuote === null ? trimmed : appendSelectedQuote(trimmed, attachedQuote.text).trimEnd();
      const refusals: string[] = [];
      const outgoingAttachments = files.flatMap((file) => {
        const restored = queueEdit !== undefined && file.sourceFile !== undefined
          ? restoredAttachmentForFile(file.sourceFile) : undefined;
        if (restored !== undefined) return [restored];
        if (file.managed === true) {
          // A managed chip's send is captured, not converted: the upload its
          // attach started is the one this send references. A failure no retry
          // can fix refuses the whole submission rather than dropping the
          // image, and a recoverable one earns its single retry at send.
          const lane = file.sourceFile === undefined ? undefined
            : attachmentUploadLane(file.sourceFile, model, imageUploads, generalUploads);
          const captured = file.sourceFile !== undefined && file.url !== undefined && lane !== undefined
            ? lane.capture(file.id, file.sourceFile, file.url)
            : null;
          if (captured?.attachment !== undefined) return [captured.attachment];
          if (captured?.refusal !== undefined) refusals.push(captured.refusal);
          return [];
        }
        return file.mediaType !== undefined && file.sourceFile !== undefined
          && !file.mediaType.startsWith("image/")
          && !modelSupportsNativeAttachment(model, file.mediaType)
          ? [{ filename: file.filename, mediaType: file.mediaType, url: "", file: file.sourceFile }]
          : file.url === undefined || !file.url.startsWith("data:") || file.mediaType === undefined
            ? []
            : [{ filename: file.filename, mediaType: file.mediaType, url: file.url, ...(file.sourceFile === undefined ? {} : { file: file.sourceFile }) }];
      });
      if (refusals.length > 0) {
        onAttachError(refusals[0]!);
        throw new Error(refusals[0]);
      }
      if (outgoingText.length === 0 && outgoingAttachments.length === 0) return;
      if (queueEdit !== undefined) {
        try {
          if (outgoingAttachments.length !== files.length) throw new Error("An attachment could not be read, so the edit was not saved.");
          await onSend(outgoingText, outgoingAttachments, text, timing);
        } catch (cause) {
          onAttachError(cause instanceof Error ? cause.message : "The queue edit could not be saved.");
          throw cause;
        }
        return;
      }
      /**
       * `/feedback` is the chat's own command, so it never becomes a turn: no
       * model is chosen for it, and a turn already running does not make it
       * wait. A refusal throws, which is what keeps the typed note in the box.
       */
      const note = onFeedback === undefined ? null : feedbackNote(outgoingText);
      if (onFeedback !== undefined && note !== null) {
        if (note.length === 0) {
          onAttachError(FEEDBACK_EMPTY_HINT);
          throw new Error(FEEDBACK_EMPTY_HINT);
        }
        if (note.length > FEEDBACK_NOTE_LIMIT) {
          onAttachError(FEEDBACK_TOO_LONG_HINT);
          throw new Error(FEEDBACK_TOO_LONG_HINT);
        }
        if (files.length > 0) {
          onAttachError(FEEDBACK_ATTACHMENT_HINT);
          throw new Error(FEEDBACK_ATTACHMENT_HINT);
        }
        onAttachError(null);
        try {
          await onFeedback(note);
        } catch (cause) {
          onAttachError(cause instanceof Error ? cause.message : FEEDBACK_FAILED_HINT);
          throw cause;
        }
        // `clearOnSubmit` is off, so the box is emptied here, and emptying it
        // is also what drops the stored draft.
        textInput.clear();
        if (attachedQuote !== null) onSentQuote(attachedQuote.id);
        return;
      }
      if (modelSelectionNeedsReplacement(model)) {
        throw new Error(MODEL_SELECTION_REQUIRED_MESSAGE);
      }
      const attachmentError = outgoingAttachments
        .map((attachment) => attachment.storedDriveFile !== undefined || (attachment.file !== undefined && attachment.file.size > MAX_SOURCE_ATTACHMENT_BYTES)
          ? null
          : attachmentErrorForModel(model, attachment.mediaType))
        .find((message): message is string => message !== null);
      if (attachmentError !== undefined) {
        onAttachError(attachmentError);
        throw new Error(attachmentError);
      }
      if (chat.current.modelConnectionBlocked) throw new Error("Reconnect Codex or choose another model before sending.");
      if (respondingToInput) throw new Error("the clarification response is still being sent");
      if (outgoingAttachments.length !== files.length) {
        onAttachError("An attachment could not be read, so it was not sent.");
        throw new Error("an attachment could not be read");
      }
      /**
       * eve runs one turn per session at a time, so a message typed mid-turn
       * waits unless plain enter asks eve to steer it into the running turn.
       * Either way the box clears as if it had been sent, because from here
       * it has been: the chat holds it now.
       */
      let dispatch = onSend;
      if (!awaitingReply && (sessionResuming || (!sessionRetired && (queueing || turnRunning)))) {
        // Queue intent belongs to the keypress, even if attachment conversion
        // finishes after the active turn. Otherwise a delayed cmd/ctrl+enter
        // message can skip messages that were already waiting.
        const mustWait = sessionResuming || queueing || !steering || queuedSendInFlight !== null;
        if (mustWait && queueFull(waiting)) {
          onAttachError(QUEUE_FULL_HINT);
          throw new Error("the queue is full");
        }
        onAttachError(null);
        if (mustWait) {
          // A queued image still needs a `data:` url in storage: browser files
          // and upload promises do not survive a reload, so the queued copy
          // waits for its prepared result before it is persisted.
          let queuedAttachments: readonly ComposerAttachment[];
          try {
            queuedAttachments = await Promise.all(outgoingAttachments.map(async (attachment) => {
              if (attachment.generalFileUpload !== undefined) return (await attachment.generalFileUpload.promise).attachment;
              if (attachment.imageUpload === undefined) return attachment;
              const resolved = await attachment.imageUpload.promise;
              return { ...attachment, url: resolved.attachment.url };
            }));
          } catch (cause) {
            onAttachError(sendFailureMessage(cause));
            throw cause;
          }
          const snapshot = fileDraft?.capture(text, files.flatMap(file => file.sourceFile === undefined ? [] : [file.sourceFile]));
          if (!await onQueue(outgoingText, queuedAttachments, timing, snapshot)) return;
          for (const file of files) generalUploads?.detach(file.id);
          // A queue save may read file bytes while the user starts the next draft.
          if (draftVersion.current.revision === submittedRevision) {
            textInput.clear();
            window.sessionStorage.removeItem(draftStorageKey(draftKey));
          }
          for (const file of files) attachments.remove(file.id);
          if (attachedQuote !== null) onSentQuote(attachedQuote.id);
          return;
        }
        dispatch = onSteer;
      }
      // AI Elements clears the box whenever this resolves, so a send that cannot
      // happen has to reject: otherwise pressing enter destroys what was typed.
      if (awaitingReply || (ordinaryDispatching.current && !steering))
        throw new Error("a turn is already running or awaiting a response");
      if (!steering) ordinaryDispatching.current = true;
      onAttachError(null);
      // These IDs were captured with the file payload before asynchronous blob
      // conversion, so cleanup owns exactly the attachments this turn dispatched.
      const sentAttachmentIds = files.map((file) => file.id);
      // A managed image's blob URL is its outgoing-row preview too: detach
      // drops the chip while the previews registry retires the url once the
      // durable copy has decoded. remove would revoke it out from under the row.
      const detachIds = new Set(files.filter((file) => file.managed === true).map((file) => file.id));
      const removeSent = (id: string) => {
        if (detachIds.has(id) && attachments.detach !== undefined) attachments.detach(id);
        else attachments.remove(id);
      };
      const sentQuote = attachedQuote;
      const draftAttempt = outgoingAttachments.length === 0 && draftAttemptAfterStreamIndex !== undefined
        ? {
            afterStreamIndex: draftAttemptAfterStreamIndex,
            deliveryId: crypto.randomUUID(),
            submittedText: text,
            text: outgoingText
          }
        : null;
      try {
        if (draftAttempt !== null) keepPendingDraftAttempt(draftKey, draftAttempt);
        const draftSnapshot = fileDraft?.capture(text, files.flatMap(file => file.sourceFile === undefined ? [] : [file.sourceFile]));
        const dispatched = dispatch(outgoingText, outgoingAttachments, text, timing, draftSnapshot, draftAttempt?.deliveryId);
        diagnostics?.record("state", steering ? "composer.steer.clear_input" : "composer.send.clear_input");
        preserveEmptyDraft.current = true;
        // The user bubble is already visible once `onSend` has dispatched. Clear
        // this controlled input now instead of keeping a duplicate in the box
        // until the server begins the turn.
        textInput.clear();
        // The submitted selection leaves the composer at once: the outgoing
        // row owns the images now, and a refused send restores the whole
        // draft rather than resurrecting only the text beside empty chips.
        for (const id of sentAttachmentIds) removeSent(id);
        if (sentQuote !== null) onSentQuote(sentQuote.id);
        if (steering) {
          activeSteeringSubmissionCount.current += 1;
          setActiveSteeringSubmissions((count) => count + 1);
        }
        const finish = async () => {
          try {
            await dispatched;
            for (const id of sentAttachmentIds) generalUploads?.detach(id);
            const draftKeyName = draftStorageKey(draftKey);
            if (window.sessionStorage.getItem(draftKeyName) === text) {
              window.sessionStorage.removeItem(draftKeyName);
            }
            clearDraftImages(draftKey);
            if (draftAttempt !== null) clearPendingDraftAttempt(draftKey, draftAttempt.deliveryId);
            if (!steering) {
              for (const id of sentAttachmentIds) removeSent(id);
              if (sentQuote !== null) onSentQuote(sentQuote.id);
            }
          } catch (cause) {
            diagnostics?.record("state", "composer.submission_failed");
            if (draftAttempt !== null) clearPendingDraftAttempt(draftKey, draftAttempt.deliveryId);
            setFailedSubmissions((current) => [...current, {
              attachmentIds: sentAttachmentIds,
              detached: true,
              files: outgoingAttachments.map(composerAttachmentFile),
              quote: sentQuote,
              text: trimmed
            }]);
            if (steering) onAttachError(STEERING_REJECTED_HINT);
            throw cause;
          } finally {
            if (steering) {
              diagnostics?.record("state", "composer.steer.settled");
              activeSteeringSubmissionCount.current -= 1;
              if (activeSteeringSubmissionCount.current === 0) preserveEmptyDraft.current = false;
              setActiveSteeringSubmissions((count) => count - 1);
            }
          }
        };
        if (steering) {
          void finish().catch(() => undefined);
          return;
        }
        await finish();
      } catch (cause) {
        if (draftAttempt !== null) clearPendingDraftAttempt(draftKey, draftAttempt.deliveryId);
        throw cause;
      } finally {
        if (!steering) {
          preserveEmptyDraft.current = false;
          ordinaryDispatching.current = false;
        }
      }
    },
    [
      attachedQuote,
      attachments,
      dictation,
      draftKey,
      draftAttemptAfterStreamIndex,
      fileDraft,
      imageUploads,
      generalUploads,
      onAttachError,
      onFeedback,
      queueEdit,
      onQueue,
      onRestoreQuote,
      onSend,
      onSentQuote,
      onSteer,
      model,
      textInput
    ]
  );

  /**
   * Plain enter steers while a turn is active, while cmd/ctrl+enter queues.
   * Shift+enter keeps making a newline, and tab keeps moving focus.
   */
  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (dictation.active) {
        if (event.key === "Enter") {
          event.preventDefault();
          dictation.stop();
        }
        return;
      }
      if (event.nativeEvent.isComposing) return;
      skillMenu.onKeyDown(event);
      if (event.defaultPrevented) return;
      agentMenu.onKeyDown(event);
      if (event.defaultPrevented) return;
      if (queueEdit !== undefined && event.key === "Escape") {
        event.preventDefault();
        if (!queueEdit.pending) queueEdit.onCancel();
        return;
      }
      const queueing = running && queuesMessage(event);
      const steering = running && steersMessage(event);
      if (!queueing && !steering) return;
      event.preventDefault();
      // The submitter carries this keystroke's intent through attachment
      // conversion without sharing mutable state with a later submission.
      const submitter = steering ? steerSubmitter.current : queueSubmitter.current;
      textareaRef.current?.form?.requestSubmit(submitter ?? undefined);
    },
    [dictation, running, skillMenu, agentMenu, queueEdit]
  );

  return (
    <>
      <p aria-live="polite" className="sr-only">{skillMenu.announcement}</p>
      <DraftKeeper draftKey={draftKey} preserveEmpty={preserveEmptyDraft} fileDraft={fileDraft} filesRestored={filesRestored} keepEmpty={queueEdit !== undefined} onError={queueEdit === undefined ? undefined : onAttachError} />
      {dictation.error !== null && (
        <ComposerNotice onDismiss={dictation.dismissError} tone="error">{dictation.error}</ComposerNotice>
      )}
      {/* Outside `PromptInput`: the input group it renders clips its children,
          which left the menu in the document at nothing wide. */}
      {skillMenu.open ? (
        <SkillMenu
          active={skillMenu.active}
          matches={skillMenu.matches}
          onHover={skillMenu.setActive}
          onPick={skillMenu.pick}
        />
      ) : commandPanel}
      {agentMenu.open && (
        <AgentMenu
          active={agentMenu.active}
          matches={agentMenu.matches}
          onHover={agentMenu.setActive}
          onPick={agentMenu.pick}
        />
      )}
      <PromptInput
        onSubmitCapture={() => { if (resuming) setSavingForReplay(true); }}
        accept={attachmentAccept}
        clearOnSubmit={false}
        data-dictating={dictation.active || undefined}
        globalDrop={fileDrop !== undefined}
        dropRegion={fileDrop?.region}
        onGlobalDragChange={fileDrop?.onDragChange}
        maxFileSize={MAX_DRIVE_ATTACHMENT_BYTES}
        maxFiles={MAX_ATTACHMENTS}
        multiple
        allowConcurrentSubmit={(event, pendingSubmitters) => {
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (steerSubmitter.current !== null && submitter === steerSubmitter.current) return true;
          return queueSubmitter.current !== null
            && submitter === queueSubmitter.current
            && ordinaryDispatching.current
            && !pendingSubmitters.includes(queueSubmitter.current)
            && !pendingSubmitters.includes(steerSubmitter.current);
        }}
        onPendingSubmittersChange={(pending) => onQueuePreparingChange?.(
          queueSubmitter.current !== null && pending.includes(queueSubmitter.current)
        )}
        // A disabled composer never starts upload work: its images keep the
        // transform-first path until sending is available again.
        managedImages={composerBlocked || (imageUploads === undefined && generalUploads === undefined) ? undefined : managedImages}
        manageFile={composerBlocked || generalUploads === undefined ? undefined : (file) => file.size > MAX_SOURCE_ATTACHMENT_BYTES
          || (!file.type.startsWith("image/")
          && !(file.type === "application/pdf" && modelSupportsNativeAttachment(model, file.type)))}
        onManagedAttached={onManagedAttached}
        onError={(problem) => onAttachError(attachMessage(problem.code))}
        onKeyDownCapture={(event) => {
          if (event.key === "Escape" && dictation.isActive()) {
            event.preventDefault();
            event.stopPropagation();
            dictation.stop();
          }
        }}
        onMouseDown={(event) => focusComposerFromEmptySpace(event, textareaRef.current)}
        onSubmit={submit}
        transformFiles={prepareFiles ?? fitImagesForModel}
        onSubmittingChange={queueEdit?.onPendingChange}
      >
        <PromptInputBody>
          <AttachmentStrip imageUploads={imageUploads} generalUploads={generalUploads} onRemove={() => onAttachError(null)} />
          {attachedQuote !== null && <SelectedQuoteChip onRemove={onRemoveQuote} text={attachedQuote.text} />}
          <ComposerEditor
            className="max-md:text-[16px]"
            agents={agentMenu.agents}
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={agentMenu.open}
            aria-controls={agentMenu.open ? "composer-agent-options" : undefined}
            aria-activedescendant={agentMenu.open ? `composer-agent-${agentMenu.active}` : undefined}
            data-testid="chat-composer"
            data-tour="composer"
            // A message waiting for access is sent and cleared as typed, so the box
            // takes no edits meanwhile that its clear would then erase.
            disabled={inputBlocked || waitingForAccess || queueEdit?.pending === true}
            onCompositionStartCapture={(event) => { event.currentTarget.dataset.composing = "true"; }}
            onCompositionEndCapture={(event) => { delete event.currentTarget.dataset.composing; }}
            onChange={(event) => {
              skillMenu.onChange(event);
              agentMenu.onChange(event);
            }}
            onClick={(event) => {
              skillMenu.onCaretMoved(event);
              agentMenu.onCaretMoved(event);
            }}
            onKeyDown={onKeyDown}
            readOnly={dictation.active || restoringDraft || sendHeld}
            onKeyUp={(event) => {
              skillMenu.onCaretMoved(event);
              agentMenu.onCaretMoved(event);
            }}
            placeholder={
              dictation.active
                ? "Go ahead, I'm listening..."
                : sendHeld
                ? status === "error" ? "Restore access to continue." : "Opening chat..."
                : pendingInputRequest
                ? "Reply to the request above to continue."
                : placeholder ?? "Do anything, or type / for skills"
            }
            ref={textareaRef}
          />
        </PromptInputBody>
        {/* Shortcut intent travels as the submitter rather than remembered
            state. These buttons are never shown or focused. */}
        <button aria-hidden="true" className="hidden" ref={queueSubmitter} tabIndex={-1} type="submit" />
        <button aria-hidden="true" className="hidden" ref={steerSubmitter} tabIndex={-1} type="submit" />
        <PromptInputFooter>
          <PromptInputTools>
            <AttachFileButton disabled={inputBlocked} holding={restoringDraft} />
            {queueEdit === undefined && dictation.status === "idle" && (
              <ModelPicker
                model={model}
                openRequest={modelPickerRequest}
                onChoose={onChooseModel}
                onChooseReasoningEffort={onChooseReasoningEffort}
                onConnectPersonal={onConnectPersonal}
                onConnectByok={onConnectByok}
                onOpenSettings={onOpenModelSettings}
              />
            )}
          </PromptInputTools>
          <div className="flex items-center gap-1">
            {queueEdit === undefined ? <>
            {dictation.status !== "idle" ? (
              <DictationControls onCancel={dictation.discard} onDone={dictation.stop} status={dictation.status} />
            ) : (
              <>
                <Hint label={dictation.supported ? "Dictate a message" : "Voice dictation is not supported in this browser. Try Chrome or Safari over HTTPS."}>
                  <PromptInputButton
                    aria-label="Start voice dictation"
                    className="composer-dictate-button size-8 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                    // Opening a chat only holds dictation back; the button keeps its look.
                    disabled={inputBlocked || !dictation.supported}
                    onClick={dictation.toggle}
                    type="button"
                  >
                    <MicIcon aria-hidden="true" className="size-4" />
                  </PromptInputButton>
                </Hint>
              </>
            )}
            {running && (textInput.value.trim().length > 0 || attachments.files.length > 0) && (
              <PromptInputButton
                aria-label="Queue message"
                className="composer-queue-button size-8 rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                disabled={inputBlocked || waitingForAccess}
                onClick={() => textareaRef.current?.form?.requestSubmit(queueSubmitter.current ?? undefined)}
                type="button"
              >
                <ClockIcon aria-hidden="true" className="size-4" />
              </PromptInputButton>
            )}
            <PromptInputSubmit
              className="composer-send-button"
              data-testid="chat-submit"
              disabled={inputBlocked || modelConnectionBlocked || waitingForAccess || (resuming && recoveryFailed) || (!running && (restoringDraft || dictation.active)) || model?.selectionErrorCode === "selected_model_unavailable"}
              onStop={onStop}
              status={resuming ? "ready" : sendingQueued !== null && status !== "streaming" ? "submitted" : status}
            />
            </> : <>
              <button className="rounded-md px-3 py-1.5 text-caption hover:bg-muted" type="button" onClick={queueEdit.onCancel}>Cancel</button>
              <button data-testid="chat-submit" disabled={queueEdit.preparingFiles} className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground text-caption disabled:opacity-50" type="submit">{queueEdit.pending ? "Updating..." : "Update"}</button>
            </>}
          </div>
        </PromptInputFooter>
      </PromptInput>
      {dictation.active && (
        <p role="status" className="sr-only">
          {dictation.status === "starting" ? "Starting microphone..." : dictation.status === "stopping" ? "Finishing dictation..." : "Listening... Press Enter or Escape to finish."}
        </p>
      )}
      {waitingForAccess && (
        <p role="status" className="mt-2 text-center text-muted-foreground text-caption">
          Your message will send when this chat is ready.
        </p>
      )}
      {resuming && (!preparingHistory || savingForReplay || queued.length > 0) && (
        <p role="status" className="sr-only">
          {savingForReplay ? "Saving your message..." : queued.length > 0
            ? preparingHistory ? "Your message will send when this conversation is ready." : "Your message will send when this conversation reconnects."
            : "Reconnecting to this conversation..."}
        </p>
      )}
      {activeSteeringSubmissions > 0 && (
        <p aria-live="polite" className="sr-only">{STEERING_PENDING_HINT}</p>
      )}
    </>
  );
}

/**
 * The messages waiting behind the running turn, above the composer in the order
 * they will be sent. A queued message is not in the transcript yet, so without
 * this it would be text that vanished on tab, and each one can still be taken
 * back out before its turn comes.
 */
function QueuedMessages({
  label,
  messages,
  onRemove,
  onMove,
  onSendNow,
  sendNowDisabled,
  onRetry,
  sending,
  onEdit,
  paused,
  onResume,
  stopping
}: {
  label: string;
  messages: readonly QueuedMessage[];
  onRemove: (id: number) => void;
  onMove?: (id: number, direction: -1 | 1) => boolean;
  onSendNow?: (id: number) => void;
  sendNowDisabled: boolean;
  onRetry: (id: number) => void;
  /** The message being sent right now, if any. */
  sending: number | null;
  onEdit?: (id: number) => boolean;
  paused: boolean;
  onResume?: () => void;
  stopping: boolean;
}) {
  const [orderNotice, setOrderNotice] = useState("");
  useEffect(() => {
    if (messages.length === 0) setOrderNotice("");
  }, [messages.length]);
  if (messages.length === 0) return null;

  return (
    <div className="mb-2 w-full">
      {orderNotice && <span role="status" className="sr-only">{orderNotice}</span>}
      {paused && <div className="mb-1 flex items-center justify-between gap-2 text-caption text-muted-foreground">
        <span role="status">Queue paused</span>
        {onResume && <button type="button" onClick={onResume} disabled={stopping || sending !== null}
          className="rounded-sm px-2 py-1 font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50">
          Resume queue
        </button>}
      </div>}
      <ul aria-label={label} className="flex w-full flex-col gap-1">
        {messages.map((message) => (
          <li
            className="queued-message-row flex w-full min-w-0 items-start gap-2 rounded-md border border-border border-dashed bg-muted/40 px-3 py-2 text-muted-foreground text-caption"
            key={message.id}
          >
            <ClockIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span className="queued-message-text min-w-0 flex-1 whitespace-pre-wrap line-clamp-2">
              {message.text.length === 0 ? attachmentSummary(message.attachments.length) : message.text}
            </span>
            {message.text.length > 0 && message.attachments.length > 0 && (
              <span className="shrink-0">{attachmentSummary(message.attachments.length)}</span>
            )}
            {/**
             * The message being sent is out of the queue's hands: taking it back
             * while eve is deciding whether it landed is what loses text, since
             * the composer cleared its own copy when it queued it.
             */}
            {message.id === sending ? (
              <span className="shrink-0">Sending</span>
            ) : (
              <>
                {onMove && messages.length > 1 && ([-1, 1] as const).map(direction => {
                  const available = moveQueued(messages, message.id, direction, sending) !== messages;
                  const label = direction === -1 ? "earlier" : "later";
                  const Icon = direction === -1 ? ChevronUpIcon : ChevronDownIcon;
                  return <button
                    aria-label={`Move queued message ${label}`}
                    aria-disabled={!available}
                    className="queued-message-action shrink-0 rounded-sm p-0.5 hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring aria-disabled:opacity-30"
                    key={direction}
                    onClick={() => {
                      if (available && onMove(message.id, direction)) setOrderNotice(`Queued message moved ${label}.`);
                    }}
                    type="button"
                  ><Icon aria-hidden="true" className="size-3.5" /></button>;
                })}
                {onSendNow && <Hint label="Send now">
                  <button
                    aria-label="Send queued message now"
                    className="queued-message-action inline-flex size-6 shrink-0 items-center justify-center rounded-sm hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
                    disabled={sendNowDisabled || message.delivery !== undefined}
                    onClick={() => onSendNow(message.id)}
                    type="button"
                  ><CornerDownRightIcon aria-hidden="true" className="size-3.5" /></button>
                </Hint>}
                {message.failed === true && (
                  <button
                    className="shrink-0 rounded-sm px-1 py-0.5 font-medium text-destructive hover:bg-background/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onClick={() => onRetry(message.id)}
                    type="button"
                  >
                    Not sent, retry
                  </button>
                )}
                <button
                  aria-label="Remove queued message"
                  className="queued-message-action shrink-0 rounded-sm p-0.5 hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={() => onRemove(message.id)}
                  type="button"
                >
                  <XIcon aria-hidden="true" className="size-3.5" />
                </button>
                {onEdit !== undefined && <button type="button" aria-label="Edit queued message"
                  disabled={message.delivery !== undefined}
                  title={message.delivery === undefined ? "Edit queued message" : "Check delivery before editing this message"}
                  className="queued-message-action shrink-0 rounded-sm p-0.5 hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50"
                  onClick={() => onEdit(message.id)}><PencilIcon aria-hidden="true" className="size-3.5" /></button>}
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function OrdinaryDraftCheckpoint({ active, draftKey, onPendingChange, onError }: {
  active: boolean;
  draftKey: string;
  onPendingChange: (pending: boolean) => void;
  onError: (message: string | null) => void;
}) {
  const { attachments } = usePromptInputController();
  const files = attachments.files;
  const sourceFile = attachments.sourceFile;
  const version = useRef(0);
  useLayoutEffect(() => {
    if (!active) return;
    const current = ++version.current;
    onPendingChange(true);
    const incoming = files.map((file): ComposerAttachment => {
      const source = sourceFile?.(file.id);
      return source === undefined
        ? { filename: file.filename, mediaType: file.mediaType, url: file.url }
        : restoredAttachmentForFile(source) ?? { filename: source.name, mediaType: source.type, url: "", file: source };
    });
    void persistQueuedAttachments(incoming).then((durable) => {
      if (version.current !== current) return;
      window.sessionStorage.setItem(draftImagesStorageKey(draftKey), JSON.stringify(durable.map(draftAttachmentMetadata)));
    }).catch(() => {
      if (version.current === current) onError("Your draft files could not be saved. Keep this page open.");
    }).finally(() => {
      if (version.current === current) onPendingChange(false);
    });
    return () => { version.current += 1; };
  }, [active, draftKey, files, onError, onPendingChange, sourceFile]);
  return null;
}

function QueuedMessageEditor({ message, formProps, preparingDraft, stopping, onUpdate, onCancel }: {
  message: QueuedMessage;
  formProps: ComposerFormProps;
  preparingDraft: boolean;
  stopping: boolean;
  onUpdate: NonNullable<ComposerProps["onUpdateQueued"]>;
  onCancel: NonNullable<ComposerProps["onCancelQueuedEdit"]>;
}) {
  const draftKey = `${formProps.draftKey}:queued-edit:${message.id}`;
  const [text] = useState(() => typeof window === "undefined" ? message.text
    : window.sessionStorage.getItem(draftStorageKey(draftKey)) ?? message.text);
  const [files] = useState(() => {
    if (typeof window === "undefined" || window.sessionStorage.getItem(draftImagesStorageKey(draftKey)) === null) return message.attachments;
    return readDraftImages(draftKey, message.attachments);
  });
  const [restored, setRestored] = useState(false);
  const [pending, setPending] = useState(false);
  const [preparingFiles, setPreparingFiles] = useState(false);
  const preparingFilesRef = useRef(0);
  const prepareFiles = useCallback(async (files: File[]): Promise<File[]> => {
    preparingFilesRef.current += 1;
    setPreparingFiles(true);
    try { return await prepareQueuedEditorFiles(files); }
    finally {
      preparingFilesRef.current -= 1;
      setPreparingFiles(preparingFilesRef.current > 0);
    }
  }, []);
  const onRestored = useCallback(() => setRestored(true), []);
  const textareaRef = useRef<ComposerInputElement>(null);
  const preserveEmptyDraft = useRef(false);
  useEffect(() => {
    textareaRef.current?.focus({ preventScroll: true });
  }, []);

  return <PromptInputProvider initialInput={text}>
    <RestoredSubmissionReceiver attachments={files} once onRestored={onRestored} />
    <QueuedEditFilesKeeper draftKey={draftKey} originals={message.attachments} ready={restored} onError={formProps.onAttachError} />
    <div className="mb-2 flex items-center justify-between gap-2">
      <p role="status" className="text-caption text-muted-foreground">{preparingDraft ? "Saving current draft..." : preparingFiles ? "Preparing files..." : stopping ? "Stopping work..." : "Editing queued message"}</p>
      {(formProps.status === "submitted" || formProps.status === "streaming") && formProps.onStop !== undefined && (
        <PromptInputSubmit status={formProps.status} onStop={formProps.onStop} disabled={stopping} title="Stop current work" />
      )}
    </div>
    <fieldset disabled={pending || preparingDraft} className="m-0 min-w-0 border-0 p-0">
      <ComposerForm {...formProps}
        attachedQuote={null} draftKey={draftKey} draftAttemptAfterStreamIndex={undefined}
        preserveEmptyDraft={preserveEmptyDraft} textareaRef={textareaRef} modelPickerRequest={null}
        imageUploads={undefined} generalUploads={undefined} prepareFiles={prepareFiles}
        status="ready" sendingQueued={null} queued={[]} pendingInputRequest={false}
        inputResponseSending={false} retired={false} skills={[]} goalCommands={[]}
        onGoalCommand={undefined} onFeedback={undefined}
        onSend={async (text, attachments) => {
          if (preparingFilesRef.current > 0) throw new Error("Wait for the selected files to finish preparing before updating this message.");
          await onUpdate(message.id, text, attachments); clearDraft(draftKey);
        }}
        queueEdit={{ pending, preparingFiles, onPendingChange: setPending, onCancel: () => {
          if (!pending && onCancel(message.id)) clearDraft(draftKey);
        } }}
      />
    </fieldset>
  </PromptInputProvider>;
}

async function prepareQueuedEditorFiles(files: File[]): Promise<File[]> {
  const fitted = await fitImagesForModel(files);
  const durable = await persistQueuedAttachments(fitted.map((file) => ({
    filename: file.name, mediaType: file.type, url: "", file
  })));
  for (const [index, file] of fitted.entries()) restoredFileAttachments.set(file, durable[index]!);
  return fitted;
}

function QueuedEditFilesKeeper({ draftKey, originals, ready, onError }: {
  draftKey: string;
  originals: readonly ComposerAttachment[];
  ready: boolean;
  onError: (message: string | null) => void;
}) {
  const { attachments } = usePromptInputController();
  const files = attachments.files;
  const sourceFile = attachments.sourceFile;
  useEffect(() => {
    if (!ready) return;
    const durable = files.map((file) => {
      const source = sourceFile?.(file.id);
      return source === undefined ? undefined : restoredAttachmentForFile(source);
    });
    if (durable.some((file) => file === undefined)) {
      onError("The edited files are still being prepared. Keep this page open.");
      return;
    }
    try {
      window.sessionStorage.setItem(draftImagesStorageKey(draftKey), JSON.stringify(durable.map((file) => {
        const originalIndex = originals.indexOf(file!);
        return { ...draftAttachmentMetadata(file!), ...(originalIndex < 0 ? {} : { draftOriginalIndex: originalIndex }) };
      })));
    } catch {
      onError("The edited files could not be saved. Keep this page open.");
    }
  }, [draftKey, files, onError, originals, ready, sourceFile]);
  return null;
}

function attachmentSummary(count: number): string {
  return `${count} attachment${count === 1 ? "" : "s"}`;
}

/** Bridges answer actions into the controlled prompt input without lifting the whole draft. */
function SelectedQuoteReceiver({
  quote,
  onHandled,
  onReceive,
  textareaRef
}: {
  quote: ComposerProps["selectedQuote"];
  onHandled: ComposerProps["onSelectedQuoteHandled"];
  onReceive: (quote: { id: number; text: string }) => void;
  textareaRef: RefObject<ComposerInputElement | null>;
}) {
  const handled = useRef<number | null>(null);

  useEffect(() => {
    if (quote === undefined || quote.id === handled.current) return;
    handled.current = quote.id;
    onReceive({ id: quote.id, text: quote.text });
    onHandled?.(quote.id);
    if (quote.focus) {
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        textarea?.focus();
        textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
      });
    }
  }, [onHandled, onReceive, quote, textareaRef]);

  return null;
}

/** Shows the answer excerpt as removable context without mixing it into the draft. */
function SelectedQuoteChip({ text, onRemove }: { text: string; onRemove: () => void }) {
  return (
    <div className="flex w-full min-w-0 items-start gap-3 border-border border-b bg-muted/70 px-4 py-3 text-page-subtitle text-muted-foreground">
      <CornerDownRightIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 flex-1 whitespace-pre-wrap line-clamp-2">“{text}”</span>
      <button
        aria-label="Remove selected quote"
        className="shrink-0 rounded-sm p-0.5 hover:bg-background/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onClick={onRemove}
        type="button"
      >
        <XIcon aria-hidden="true" className="size-4" />
      </button>
    </div>
  );
}

/**
 * The model this member's turns run on. The choice is saved rather than sent
 * with the message, so it holds for the turn started in another tab and for the
 * one still running after a reload, and the list is the server's own catalog:
 * a model the router would refuse is never offered here.
 *
 * A turn already running keeps the model it started on, so switching mid-turn
 * is allowed and takes effect on the next message.
 *
 * A member's own linked Codex account is listed by model, since those turns
 * are billed to their own subscription and the subscription is what names the
 * models; they are marked free. The server decides whether they are offered.
 * A personal model also takes a reasoning effort, which only the subscription
 * honours: the managed lanes decide their own.
 *
 * Managed picking happens in lanes, not models: the picker offers "High"
 * and "Normal" rather than lab and model names, so a member chooses how
 * much model a turn gets instead of knowing one provider's lineup from another's.
 */
const BYOK_PROVIDER_NAMES: Record<"openai" | "anthropic" | "openrouter", string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter"
};

/** The personal Codex model the effort slider picks when none is chosen yet. */
const DEFAULT_PERSONAL_CODEX_MODEL = "codex:gpt-6-luna";

function ModelPicker({
  model,
  openRequest = null,
  onChoose,
  onChooseReasoningEffort,
  onConnectPersonal,
  onConnectByok,
  onOpenSettings
}: {
  model: ModelInfo | null;
  openRequest?: ModelPickerRequest | null;
  onChoose: (model: string) => void;
  onChooseReasoningEffort: (effort: string) => void;
  onConnectPersonal: (provider?: "codex" | "claude") => void;
  onConnectByok: (provider: "openai" | "anthropic" | "openrouter") => void;
  onOpenSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  // The list opens on the lanes; the Personal Codex and BYOK rows drill into
  // their own pages, and reopening starts over.
  const [view, setView] = useState<"lanes" | "personal" | "claude" | "byok" | "byok:openai" | "byok:anthropic" | "byok:openrouter">("lanes");
  useEffect(() => {
    if (openRequest === null) return;
    setView(openRequest.page === "lanes" ? "lanes" : homeView());
    setOpen(true);
    // Only a new request opens the picker; the page it lands on is read once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest]);
  const options = model?.options ?? [];

  // The served catalog listed strongest lane first; a linked Codex account
  // adds one Personal Codex row that opens onto the models it can run, or a
  // single connect prompt unlinked. API-key providers list the same way.
  const lanes = useMemo(
    () => options
      .filter((option) => option.provider !== "codex" && option.provider !== "claude" && option.byokProvider === undefined)
      .sort((left, right) => laneRank(left) - laneRank(right)),
    [options]
  );
  const personalRows = useMemo(() => options.filter((option) => option.provider === "codex"), [options]);
  const claudeRows = options.filter((option) => option.provider === "claude");
  const claudeLinked = claudeRows.length > 0 && claudeRows.every((option) => option.linked !== false);
  const personalLinked = personalRows.every((option) => option.linked !== false);
  const byokRowsFor = useCallback(
    (provider: "openai" | "anthropic" | "openrouter") => options.filter((option) => option.byokProvider === provider),
    [options]
  );
  const byokLinked = useCallback(
    (provider: "openai" | "anthropic" | "openrouter") => {
      const rows = byokRowsFor(provider);
      return rows.length > 0 && rows.every((option) => option.linked !== false);
    },
    [byokRowsFor]
  );

  // A fast variant is not its own row, so the saved choice finds the row it
  // belongs to.
  const selected = options.find(
    (option) => option.id === model?.model || (model?.model !== null && option.fastId === model?.model)
  );
  const unavailablePersonal = selected === undefined &&
    model?.serviceTier === "linked_codex" &&
    model.selectionErrorCode !== "selected_model_unavailable";
  const unavailableClaude = model?.serviceTier === "linked_claude" && !claudeLinked;
  // A saved byok choice whose key was removed is a stale id no row carries.
  const unavailableByokProvider = selected === undefined &&
    model?.serviceTier === "member_api_key" &&
    model.selectionErrorCode !== "selected_model_unavailable" &&
    model.model?.startsWith("byok:")
    ? (model.model.split(":")[1] as "openai" | "anthropic" | "openrouter")
    : null;
  const picks = (option: ModelOption) => option.id === model?.model || option.fastId === model?.model;

  const choose = (option: ModelOption) => {
    setOpen(false);
    onChoose(option.id);
  };
  const openPersonal = () => {
    // With no Codex account linked the row is the connect prompt, not a pick.
    if (!personalLinked) {
      setOpen(false);
      onConnectPersonal();
      return;
    }
    setView("personal");
  };
  const openByok = (provider: "openai" | "anthropic" | "openrouter") => {
    // With no key stored the row is the connect prompt, not a pick.
    if (!byokLinked(provider)) {
      setOpen(false);
      onConnectByok(provider);
      return;
    }
    setView(`byok:${provider}`);
  };
  const choosePersonal = (option: ModelOption) => {
    setOpen(false);
    onChoose(option.id);
  };
  const openSettings = () => {
    setOpen(false);
    onOpenSettings();
  };
  const setOpenFresh = (next: boolean) => {
    if (next) setView(homeView());
    setOpen(next);
  };
  // The saved "codex" choice means the account's automatic model, which the
  // server reports as the exact model it resolves to, so it lands on that row.
  const personalPicked = selected?.provider === "codex" && personalLinked;
  // Setting an effort before picking a personal model picks Luna, the
  // lightest one, so the slider is never a dead control on that page.
  const personalDefault = personalRows.find((option) => option.id === DEFAULT_PERSONAL_CODEX_MODEL) ?? personalRows.at(-1);
  const choosePersonalEffort = (effort: string) => {
    if (!personalPicked && personalDefault !== undefined) onChoose(personalDefault.id);
    onChooseReasoningEffort(effort);
  };
  const byokPickedFor = (provider: "openai" | "anthropic" | "openrouter") => selected?.byokProvider === provider;
  const claudePicked = selected?.provider === "claude" && claudeLinked;
  // Unsaved, Claude thinks at its own default, high, rather than Codex's low.
  const claudeEffortDefault = "high";
  // The picker opens where the model in use lives, so a member on their own
  // account reaches its models and reasoning effort in one click. The back
  // arrow there leads to the lanes.
  const homeView = (): typeof view => {
    if (selected?.provider === "claude" && claudeLinked) return "claude";
    if (personalPicked) return "personal";
    const provider = selected?.byokProvider;
    return provider !== undefined && byokLinked(provider) ? `byok:${provider}` : "lanes";
  };
  const efforts = model?.reasoningEfforts ?? [];
  const personalDetail = personalLinked && personalPicked && selected !== undefined ? laneLabel(selected) : undefined;
  const byokDetail = (provider: "openai" | "anthropic" | "openrouter") =>
    !byokLinked(provider)
      ? undefined
      : byokPickedFor(provider) && selected !== undefined
        ? laneLabel(selected)
        : undefined;
  const byokRowDetail = selected?.byokProvider !== undefined && selected !== undefined
    ? laneLabel(selected)
    : unavailableByokProvider !== null
      ? BYOK_PROVIDER_NAMES[unavailableByokProvider]
      : undefined;

  if (model === null || options.length === 0) {
    return <span className="px-1 text-muted-foreground text-caption">{model?.model ?? "model"}</span>;
  }

  return (
    <Popover onOpenChange={setOpenFresh} open={open}>
      <PopoverTrigger
        aria-label="Model"
        data-tour="model-picker"
        className="flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[13px] text-muted-foreground outline-hidden transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:bg-foreground/[0.05] focus-visible:text-foreground aria-expanded:bg-foreground/[0.06] aria-expanded:text-foreground"
        type="button"
      >
        {(unavailablePersonal || selected?.provider === "codex") && <PickerMark provider="codex" />}
        {(unavailableClaude || selected?.provider === "claude") && <PickerMark provider="claude" />}
        {(unavailableByokProvider !== null ? unavailableByokProvider : selected?.byokProvider) !== undefined && (
          <PickerMark provider={unavailableByokProvider ?? selected?.byokProvider ?? "openai"} />
        )}
        <span className="min-w-0 truncate">{model.selectionErrorCode === "selected_model_unavailable"
          ? "Choose a replacement"
          : unavailablePersonal
            ? "Personal (unavailable)"
            : unavailableClaude ? "Claude (unavailable)"
            : unavailableByokProvider !== null
              ? `${BYOK_PROVIDER_NAMES[unavailableByokProvider]} key (unavailable)`
              : (selected === undefined ? model.model : laneLabel(selected))}</span>
        {(personalPicked || selected?.byokProvider !== undefined || (claudePicked && selected?.reasoning !== false)) && model.reasoningEffort !== "none" ? (
          <EffortBars className="opacity-60" effort={effectiveEffort(model.reasoningEffort, claudePicked ? claudeEffortDefault : undefined)} efforts={efforts} />
        ) : null}
      </PopoverTrigger>
      {/* Always above the input: the pages differ in height, and letting each
          one pick its own side made going back flip the popover over. Capped
          at the room above, a long model list scrolls instead of pushing the
          header off screen. */}
      <PopoverContent align="start" className="flex max-h-(--radix-popover-content-available-height) w-[260px] flex-col overflow-hidden rounded-[10px] border-0 bg-white/[0.94] p-0 shadow-[var(--puffle-shadow)] ring-1 ring-foreground/10 backdrop-blur-[4px] dark:bg-[color-mix(in_srgb,var(--puffle-modal)_94%,transparent)] dark:ring-1 dark:ring-white/[0.06] [&_[data-slot=command]]:min-h-0 [&_[data-slot=command]]:rounded-none! [&_[data-slot=command]]:bg-transparent" collisionPadding={8} side="top">
        {view === "claude" ? (
          <>
            <Command defaultValue={claudeRows.find(picks)?.label} key="claude">
              <PickerBackHeader onBack={() => setView("lanes")} onSettings={openSettings} title="Personal Claude" />
              <CommandList><CommandGroup>{claudeRows.map((option) => <PickerRow key={option.id} label={option.label}
                onSelect={() => choose(option)} picked={picks(option)} provider="claude"
                tooltip="Runs on your connected Claude subscription" value={option.label} />)}</CommandGroup></CommandList>
            </Command>
            {efforts.length > 0 ? (
              <EffortPicker
                defaultEffort={claudeEffortDefault}
                disabled={!claudePicked || selected?.reasoning === false}
                disabledNote={claudePicked ? "not for this model" : undefined}
                efforts={efforts}
                onChoose={onChooseReasoningEffort}
                selected={model.reasoningEffort}
              />
            ) : null}
          </>
        ) : view === "personal" ? (
          <>
            {/* Each page is its own Command so drilling in starts the
                highlight over on the first row. */}
            <Command defaultValue={(() => { const row = personalRows.find(picks); return row === undefined ? undefined : laneLabel(row); })()} key="personal">
              <PickerBackHeader onBack={() => setView("lanes")} onSettings={openSettings} title="Personal Codex" />
              <CommandList>
                <CommandGroup>
                  {personalRows.map((option) => (
                    <PickerRow
                      key={option.id}
                      label={laneLabel(option)}
                      onSelect={() => choosePersonal(option)}
                      picked={picks(option)}
                      provider="codex"
                      tooltip="Runs on your connected Codex subscription"
                      value={laneLabel(option)}
                    />
                  ))}
                </CommandGroup>
              </CommandList>
            </Command>
            {efforts.length > 0 ? (
              <EffortPicker
                efforts={efforts}
                onChoose={choosePersonalEffort}
                pickAny={!personalPicked}
                selected={model.reasoningEffort}
              />
            ) : null}
          </>
        ) : view === "byok" ? (
          <Command key="byok">
            <PickerBackHeader onBack={() => setView("lanes")} onSettings={openSettings} title="BYOK" />
            {/* Held at the lanes page's height: the hover swap happens under a
                parked cursor, and a shorter page would drop it outside the
                popover so the follow-up click dismissed instead. */}
            <CommandList className="min-h-44">
              <CommandGroup>
                {(["openai", "anthropic", "openrouter"] as const).map((provider) => {
                  const name = BYOK_PROVIDER_NAMES[provider];
                  const linked = byokLinked(provider);
                  return (
                    <PickerRow
                      detail={byokDetail(provider)}
                      key={provider}
                      label={name}
                      onSelect={() => openByok(provider)}
                      picked={byokPickedFor(provider) || unavailableByokProvider === provider}
                      provider={provider}
                      tooltip={linked ? `Runs on your ${name} API key` : `Add your ${name} API key`}
                      trailing={linked ? <ChevronRightIcon className="size-3 opacity-60" /> : <ConnectMark />}
                      value={name}
                    />
                  );
                })}
              </CommandGroup>
            </CommandList>
          </Command>
        ) : view === "byok:openai" || view === "byok:anthropic" || view === "byok:openrouter" ? (
          (() => {
            const provider = view.slice(5) as "openai" | "anthropic" | "openrouter";
            const rows = byokRowsFor(provider);
            const name = BYOK_PROVIDER_NAMES[provider];
            return (
              <>
                <Command defaultValue={rows.find(picks)?.id} key={view}>
                  <PickerBackHeader onBack={() => setView("byok")} onSettings={openSettings} title={name} />
                  <CommandList>
                    <CommandGroup>
                      {rows.map((option) => (
                        <PickerRow
                          key={option.id}
                          label={laneLabel(option)}
                          onSelect={() => choosePersonal(option)}
                          picked={picks(option)}
                          provider={provider}
                          tooltip={`Runs on your ${name} API key`}
                          value={option.id}
                        />
                      ))}
                    </CommandGroup>
                  </CommandList>
                </Command>
                {efforts.length > 0 ? (
                  <EffortPicker
                    disabled={!byokPickedFor(provider)}
                    efforts={efforts}
                    onChoose={onChooseReasoningEffort}
                    selected={model.reasoningEffort}
                  />
                ) : null}
              </>
            );
          })()
        ) : (
          <Command
            defaultValue={(() => {
              const lane = lanes.find(picks);
              if (lane !== undefined) return laneLabel(lane);
              if (personalPicked) return "Personal Codex";
              if (selected?.provider === "claude") return "Personal Claude";
              if (selected?.byokProvider !== undefined || unavailableByokProvider !== null) return "BYOK";
              return undefined;
            })()}
            key="lanes"
          >
            <PickerHeader onSettings={openSettings} title="Models" />
            <CommandList>
              <CommandGroup>
                {lanes.map((option) => (
                  <PickerRow
                    key={option.id}
                    label={laneLabel(option)}
                    onSelect={() => choose(option)}
                    picked={picks(option)}
                    value={laneLabel(option)}
                  />
                ))}
              </CommandGroup>
              {/* Included models above, your own subscriptions and keys below. */}
              <CommandSeparator className="-mx-1 my-1" />
              <div className="px-2 py-[5px] font-[510] text-[12px] text-muted-foreground">Your accounts</div>
              <CommandGroup>
                {personalRows.length > 0 ? (
                  <PickerRow
                    detail={personalDetail}
                    label="Personal Codex"
                    onSelect={openPersonal}
                    picked={personalPicked}
                    provider="codex"
                    tooltip={personalLinked ? "Runs on your connected Codex subscription" : "Connect your Codex account"}
                    trailing={personalLinked ? <ChevronRightIcon className="size-3 opacity-60" /> : <ConnectMark />}
                    value="Personal Codex"
                  />
                ) : null}
                {claudeRows.length > 0 && <PickerRow label="Personal Claude"
                  onSelect={() => { if (claudeLinked) setView("claude"); else { setOpen(false); onConnectPersonal("claude"); } }}
                  picked={selected?.provider === "claude"} provider="claude" tooltip="Runs on your own Claude subscription"
                  trailing={claudeLinked ? <ChevronRightIcon className="size-3 opacity-60" /> : <ConnectMark />} value="Personal Claude" />}
                {/* BYOK is one row: clicking it opens the provider list rather
                    than crowding the lanes with two rows. */}
                <PickerRow
                  detail={byokRowDetail}
                  icon={<KeyIcon className="size-3.5 shrink-0" />}
                  label="BYOK"
                  onSelect={() => setView("byok")}
                  picked={selected?.byokProvider !== undefined || unavailableByokProvider !== null}
                  tooltip="Run on your own OpenAI, Anthropic, or OpenRouter API key"
                  trailing={<ChevronRightIcon className="size-3 opacity-60" />}
                  value="BYOK"
                />
              </CommandGroup>
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Reasoning effort for the picked personal Codex model: how long it thinks
 * before answering. A member who never touched this runs at low, so the thumb
 * starts there. Only a personal model takes it, so the row is only there when
 * one is picked.
 */
function EffortPicker({
  defaultEffort,
  disabled = false,
  disabledNote = "pick a model above",
  efforts,
  onChoose,
  pickAny = false,
  selected
}: {
  /** What an unsaved effort runs at, where it is not the Codex default. */
  defaultEffort?: string;
  disabled?: boolean;
  disabledNote?: string;
  efforts: readonly string[];
  onChoose: (effort: string) => void;
  /** Every stop counts as a choice, even the saved one, because choosing also picks the model. */
  pickAny?: boolean;
  selected: string;
}) {
  const choices = efforts;
  const last = choices.length - 1;
  const selectedIndex = Math.max(0, choices.indexOf(effectiveEffort(selected, defaultEffort)));
  // Where a drag currently rests. The choice is saved once, on release, rather
  // than on every stop the pointer passes.
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const index = dragIndex ?? selectedIndex;
  const atMost = !disabled && last > 0 && index === last;

  // Stops run between the thumb's centre at either end, inset by the same gap
  // the thumb keeps above and below, so it always sits inside the track.
  const edge = EFFORT_INSET + EFFORT_THUMB / 2;
  const stopAt = (stop: number) =>
    `calc(${edge}px + (100% - ${edge * 2}px) * ${last === 0 ? 0 : stop / last})`;
  const indexAt = (clientX: number) => {
    const track = trackRef.current?.getBoundingClientRect();
    if (track === undefined || last === 0) return 0;
    const ratio = (clientX - track.left - edge) / (track.width - edge * 2);
    return Math.round(Math.min(1, Math.max(0, ratio)) * last);
  };
  const choose = (stop: number) => {
    setDragIndex(null);
    if (pickAny || choices[stop] !== selected) onChoose(choices[stop]);
  };
  const step = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const next = event.key === "ArrowRight" || event.key === "ArrowUp"
      ? Math.min(last, index + 1)
      : event.key === "ArrowLeft" || event.key === "ArrowDown"
        ? Math.max(0, index - 1)
        : event.key === "Home" ? 0 : event.key === "End" ? last : null;
    if (next === null) return;
    event.preventDefault();
    choose(next);
    trackRef.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  };

  return (
    <div
      aria-disabled={disabled || undefined}
      aria-label="Reasoning effort"
      className={cn("mx-1 mb-1 flex shrink-0 flex-col gap-1.5 rounded-lg bg-foreground/[0.035] px-3 pt-2 pb-2.5", disabled && "opacity-50")}
      onKeyDown={step}
      role="radiogroup"
    >
      <div className="flex items-baseline justify-between gap-2 text-body">
        <span className="text-muted-foreground">Reasoning effort</span>
        {disabled
          ? <span className="truncate text-caption text-muted-foreground">{disabledNote}</span>
          : <EffortBars className="self-center text-foreground" effort={choices[index]} efforts={choices} />}
      </div>
      <div
        className={cn(
          "relative touch-none select-none rounded-md bg-muted",
          disabled ? "cursor-default" : "cursor-pointer"
        )}
        onPointerCancel={() => setDragIndex(null)}
        onPointerDown={(event) => {
          if (disabled || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragIndex(indexAt(event.clientX));
        }}
        onPointerMove={(event) => {
          if (dragIndex !== null) setDragIndex(indexAt(event.clientX));
        }}
        onPointerUp={(event) => {
          if (dragIndex !== null) choose(indexAt(event.clientX));
        }}
        ref={trackRef}
        style={{ height: EFFORT_TRACK }}
      >
        <div
          aria-hidden="true"
          className={cn(
            "absolute inset-y-0 left-0 overflow-hidden rounded-md transition-[width,background-color] duration-150",
            atMost ? "bg-transparent" : "bg-foreground/10"
          )}
          style={{ width: `calc(${stopAt(index)} + ${edge}px)` }}
        >
          {atMost ? <EffortFlow /> : null}
        </div>
        {choices.map((effort, stop) => (
          <span
            aria-hidden="true"
            className={cn(
              "absolute top-1/2 size-[3px] -translate-x-1/2 -translate-y-1/2 rounded-full",
              stop <= index && !atMost ? "bg-foreground/50" : "bg-foreground/25"
            )}
            key={effort}
            style={{ left: stopAt(stop) }}
          />
        ))}
        <span
          aria-hidden="true"
          className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-[4px] bg-foreground shadow-sm transition-[left] duration-150"
          style={{ height: EFFORT_TRACK - EFFORT_INSET * 2, left: stopAt(index), width: EFFORT_THUMB }}
        />
        {/* The stops themselves, for keyboards and screen readers. A pointer
            is handled by the track, so a mouse click (detail > 0) is ignored
            here rather than saved twice. */}
        {choices.map((effort, stop) => (
          <button
            aria-checked={stop === selectedIndex}
            aria-label={effortLabel(effort)}
            className="absolute inset-y-0 w-5 -translate-x-1/2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            disabled={disabled}
            key={effort}
            onClick={(event) => {
              if (event.detail === 0) choose(stop);
            }}
            role="radio"
            style={{ left: stopAt(stop) }}
            tabIndex={stop === selectedIndex ? 0 : -1}
            type="button"
          />
        ))}
      </div>
      <div className="flex justify-between text-caption text-muted-foreground">
        <span>Faster</span>
        <span>Smarter</span>
      </div>
    </div>
  );
}

/**
 * The top effort's fill: a field of small dots in the accent colour, brightest
 * at the thumb and fading out toward the left. Picking the effort sweeps the
 * dots in from the thumb leftward, and from then on they drift slowly left,
 * dimming as they go. It holds one still frame for anyone who asked for
 * reduced motion.
 */
function EffortFlow() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (canvas === null || context === null || context === undefined) return;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const color = getComputedStyle(canvas).color;
    let width = 0;
    let height = 0;
    let frame = 0;

    const startedAt = performance.now();

    const draw = (time: number) => {
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      const columns = Math.floor(width / EFFORT_DOT_PITCH);
      const rows = Math.floor(height / EFFORT_DOT_PITCH);
      const left = (width - columns * EFFORT_DOT_PITCH + EFFORT_DOT_PITCH - EFFORT_DOT) / 2;
      const top = (height - rows * EFFORT_DOT_PITCH + EFFORT_DOT_PITCH - EFFORT_DOT) / 2;
      const seconds = still ? 0 : (time - startedAt) / 1000;
      // The sweep's leading edge, from the thumb (1) to the far left (0).
      const front = still ? 0 : 1 - Math.min(1, seconds / EFFORT_SWEEP_SECONDS);
      // How many columns the pattern has drifted left so far.
      const drift = seconds * EFFORT_DRIFT_COLUMNS_PER_SECOND;
      const step = Math.floor(drift);
      const blend = drift - step;
      for (let column = 0; column < columns; column += 1) {
        const along = columns === 1 ? 1 : column / (columns - 1);
        const reveal = Math.min(1, Math.max(0, (along - front) / 0.12 + 1));
        // Nothing at the far left, rising to full at the thumb.
        const ramp = Math.max(0, (along - 0.04) / 0.96) ** 0.9 * reveal;
        if (ramp < 0.02) continue;
        for (let row = 0; row < rows; row += 1) {
          // Each dot reads the pattern a little further right as time passes,
          // blended between neighbours, so the pattern glides left smoothly.
          const here = dotSeed(column + step, row);
          const next = dotSeed(column + step + 1, row);
          const glow = here + (next - here) * blend;
          // Every dot keeps a faint floor so the grid reads as a grid, and a
          // few burn bright on top of it.
          const alpha = ramp * (0.35 + 0.65 * glow ** 3);
          if (alpha < 0.04) continue;
          context.globalAlpha = alpha;
          context.fillRect(left + column * EFFORT_DOT_PITCH, top + row * EFFORT_DOT_PITCH, EFFORT_DOT, EFFORT_DOT);
        }
      }
      context.globalAlpha = 1;
    };
    const resize = () => {
      const box = canvas.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      width = box.width;
      height = box.height;
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      if (still) draw(0);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    if (!still) {
      const loop = (time: number) => {
        draw(time);
        frame = requestAnimationFrame(loop);
      };
      frame = requestAnimationFrame(loop);
    }
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  return <canvas aria-hidden="true" className="absolute inset-0 size-full text-muted-foreground" ref={canvasRef} />;
}

/** A steady pseudo-random 0..1 per dot, so each one shimmers on its own beat. */
function dotSeed(column: number, row: number): number {
  const value = Math.sin(column * 127.1 + row * 311.7) * 43758.5453;
  return value - Math.floor(value);
}

const EFFORT_DOT = 2.75;
const EFFORT_DOT_PITCH = 4;
const EFFORT_SWEEP_SECONDS = 1.2;
const EFFORT_DRIFT_COLUMNS_PER_SECOND = 2;

/** The effort slider's track height, its thumb width, and the gap the thumb keeps from every edge. */
const EFFORT_TRACK = 20;
const EFFORT_THUMB = 12;
const EFFORT_INSET = 2;

/**
 * The effort a turn actually runs at. Nothing saved ("default") runs at low,
 * the runtime's DEFAULT_CODEX_REASONING_EFFORT, unless the model has its own.
 */
function effectiveEffort(effort: string, fallback = "low"): string {
  return effort === "default" ? fallback : effort;
}

function effortLabel(effort: string): string {
  switch (effort) {
    case "low": return "Low";
    case "medium": return "Med";
    case "high": return "High";
    case "xhigh": return "XHigh";
    default: return effort;
  }
}

/** Effort as rising bars, one per stop, lit up to the chosen one. */
function EffortBars({ className, effort, efforts }: { className?: string; effort: string; efforts: readonly string[] }) {
  const lit = efforts.indexOf(effort);
  return (
    <span aria-label={`${effortName(effort)} effort`} className={cn("inline-flex h-3 shrink-0 items-end gap-[2px]", className)} role="img">
      {efforts.map((stop, index) => (
        <span
          aria-hidden="true"
          className={cn("w-[3px] rounded-[1px] bg-current transition-opacity duration-150", index > lit && "opacity-25")}
          key={stop}
          style={{ height: `${((index + 1) / efforts.length) * 100}%` }}
        />
      ))}
    </span>
  );
}

/** The effort's full name, for the bars' label and the slider's stops. */
function effortName(effort: string): string {
  switch (effort) {
    case "medium": return "Medium";
    case "xhigh": return "Extra high";
    default: return effortLabel(effort);
  }
}

/** The bar above a drilled-in page: a way back, what is listed, and the way to the model settings. */
function PickerBackHeader({ onBack, onSettings, title }: { onBack: () => void; onSettings: () => void; title: string }) {
  return (
    <div className="flex h-[38px] shrink-0 items-center gap-1 border-black/[0.06] border-b px-1.5 font-[510] text-[13px] text-foreground dark:border-white/[0.06]">
      <button
        aria-label="Back to models"
        className="relative flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-black/[0.06] hover:text-foreground dark:hover:bg-white/[0.06] before:absolute before:-inset-x-1 before:-inset-y-1 before:content-['']"
        onClick={onBack}
        onKeyDown={keepKeyFromCommand}
        type="button"
      >
        <ChevronLeftIcon className="size-4" />
      </button>
      <span className="truncate">{title}</span>
      <PickerSettingsButton onClick={onSettings} />
    </div>
  );
}

/** The bar above the picker: what is listed, and the way to the model settings. */
function PickerHeader({ onSettings, title }: { onSettings: () => void; title: string }) {
  return (
    <div className="flex h-[38px] shrink-0 items-center border-black/[0.06] border-b pr-1.5 pl-3 font-[510] text-[13px] text-foreground dark:border-white/[0.06]">
      <span className="truncate">{title}</span>
      <PickerSettingsButton onClick={onSettings} />
    </div>
  );
}

/** A header button sits inside `Command`, which would take Enter as picking the highlighted row. */
function keepKeyFromCommand(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

function PickerSettingsButton({ onClick }: { onClick: () => void }) {
  return (
    <span className="ml-auto flex">
      <Hint label="Model settings">
        <button
          aria-label="Model settings"
          className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-hidden hover:bg-muted hover:text-foreground focus-visible:bg-muted focus-visible:text-foreground"
          onClick={onClick}
          onKeyDown={keepKeyFromCommand}
          type="button"
        >
          <SettingsIcon className="size-3.5" />
        </button>
      </Hint>
    </span>
  );
}

/** What the picker calls a row: the lane a managed model answers, or the personal model's own name. */
function laneLabel(option: ModelOption): string {
  if (option.provider === "codex") return option.linked === false ? "Personal" : option.label;
  if (option.provider === "claude") return option.label;
  if (option.byokProvider !== undefined) return option.label;
  if (option.internal === true) return "Uncensored";
  switch (option.tier) {
    case "high": return "High";
    case "medium": return "Normal";
    default: return "Low";
  }
}

/** Lanes read strongest first, whatever order the server sent them in. */
function laneRank(option: ModelOption): number {
  return ["high", "medium", "low"].indexOf(option.tier ?? "low");
}

/** One pickable lane in the picker. */
/** A row's mark: Codex and Claude in their own colours, an API provider in the text colour. */
function PickerMark({ provider }: { provider: string }) {
  if (provider === "codex") return <CodexMark className="size-3.5 shrink-0" />;
  return (
    <span className="flex shrink-0" style={provider === "claude" ? { color: BRAND_TILES.claude.color } : undefined}>
      <ProviderMark className="size-3.5" provider={provider} />
    </span>
  );
}

/** Marks a row that is not connected yet: picking it starts the connection. */
function ConnectMark() {
  return (
    <>
      <PlusIcon aria-hidden="true" className="size-3 opacity-60" />
      <span className="sr-only">Connect</span>
    </>
  );
}

function PickerRow({
  detail,
  icon,
  label,
  onSelect,
  picked,
  provider,
  tooltip,
  trailing,
  value
}: {
  detail?: string;
  /** A glyph for a row that has no provider mark. */
  icon?: ReactNode;
  label: string;
  onSelect: () => void;
  /** The current choice keeps the hover tint, as in Devin's picker. */
  picked: boolean;
  provider?: string;
  tooltip?: string;
  trailing?: ReactNode;
  value: string;
}) {
  const mark = provider === undefined ? icon : <PickerMark provider={provider} />;
  return (
    <CommandItem
      className={cn(
        "h-[30px] gap-2 rounded-md! px-2 py-1.5 text-[13px] leading-[18px] data-selected:bg-black/[0.06] dark:data-selected:bg-white/[0.06] [&>svg:last-child]:hidden",
        picked && "bg-black/[0.06] dark:bg-white/[0.06]",
      )}
      data-picked={picked ? "true" : undefined}
      onSelect={onSelect}
      value={value}
    >
      {mark === undefined ? null : <span className="flex size-[18px] shrink-0 items-center justify-center">{mark}</span>}
      <Hint label={tooltip}>
        <span className="min-w-0 flex-1 truncate text-foreground">{label}</span>
      </Hint>
      {detail === undefined ? null : <span className="shrink-0 text-[12px] text-muted-foreground tabular-nums">{detail}</span>}
      {trailing ?? null}
    </CommandItem>
  );
}



/**
 * The `/` menu's state, driven by the caret rather than by a trigger button:
 * a slash that starts a word opens the org's skills, typing narrows them, and
 * picking one writes `/slug ` into the draft. The menu owns the arrow keys and
 * enter only while it is open, so enter still sends the message otherwise.
 */
function useSkillMenu({
  skills,
  goalCommands,
  onGoalCommand,
  chatCommands,
  onChatCommand,
  onChatCommandsShown,
  onInserted,
  feedbackOffered,
  textareaRef,
  textInput
}: {
  skills: readonly Skill[];
  goalCommands: readonly GoalSlashCommand[];
  onGoalCommand?: (command: GoalSlashCommand) => void;
  chatCommands: readonly ChatCommand[];
  onChatCommand?: (command: ChatCommand) => void;
  onChatCommandsShown?: (ids: readonly ChatCommandId[]) => void;
  /** Hears the draft a command rewrote, so the menu it hands over to opens. */
  onInserted: (event: { currentTarget: ComposerInputElement }) => void;
  feedbackOffered: boolean;
  textareaRef: RefObject<ComposerInputElement | null>;
  textInput: { setInput: (value: string) => void; value: string };
}) {
  const [mention, setMention] = useState<SkillMention | null>(null);
  const [commandMention, setCommandMention] = useState<SkillMention | null>(null);
  // Whether the command's slash opens the draft, which is the only place an app command is offered.
  const [commandStartsDraft, setCommandStartsDraft] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  // The slash the member closed the menu on, so escape does not reopen it on
  // the next keystroke of the same word.
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [active, setActive] = useState(0);

  const matches = useMemo<readonly SlashSuggestion[]>(() => {
    const skillQuery = mention?.query ?? "";
    const commandQuery = commandMention?.query ?? "";
    const normalized = commandQuery.trim().toLowerCase();
    const commands = goalCommands
      .filter((command) => command.label.slice(1).toLowerCase().includes(normalized))
      .map((command) => ({ kind: "command" as const, command }));
    const drafted = feedbackOffered && FEEDBACK_SLASH_COMMAND.label.slice(1).includes(normalized)
      ? [{ kind: "draft-command" as const, command: FEEDBACK_SLASH_COMMAND }]
      : [];
    const actions = commandMention === null ? [] : matchChatCommands(chatCommands, commandQuery, commandStartsDraft)
      .map((command) => ({ kind: "chat" as const, command }));
    const skillRows = (mention === null ? [] : matchSkills(skills, skillQuery)).map((skill) => ({ kind: "skill" as const, skill }));
    const commandRows = [...actions.filter((entry) => entry.command.group === "actions"), ...commands, ...drafted,
      ...actions.filter((entry) => entry.command.group !== "actions")];
    // A typed word puts matching skills first: applying one only fills the
    // draft, while a command acts at once, so enter takes the safer pick. The
    // menu draws its groups in this order, so the arrow keys walk them as drawn.
    return skillQuery !== "" && skillRows.length > 0 ? [...skillRows, ...commandRows] : [...commandRows, ...skillRows];
  }, [chatCommands, commandMention, commandStartsDraft, feedbackOffered, goalCommands, mention, skills]);
  const activeMention = commandMention ?? mention;
  const open = activeMention !== null && activeMention.start !== dismissedAt && matches.length > 0;
  const shownMatches = useRef(matches);
  shownMatches.current = matches;
  useEffect(() => {
    if (!open) return;
    const ids = shownMatches.current.flatMap((entry) => entry.kind === "chat" ? [entry.command.id] : []);
    if (ids.length > 0) onChatCommandsShown?.(ids);
  }, [onChatCommandsShown, open]);
  const index = Math.min(active, Math.max(matches.length - 1, 0));

  const tracked = useRef<{ command: SkillMention | null; skill: SkillMention | null }>({ command: null, skill: null });

  const track = useCallback((element: ComposerInputElement) => {
    const caret = element.selectionStart ?? element.value.length;
    const next = { command: slashCommandAt(element.value, caret), skill: skillMentionAt(element.value, caret) };
    const current = tracked.current;
    // A keyup follows every arrow key with the caret unmoved, so a mention that
    // has not changed leaves the highlight where the member put it.
    if (current.command?.start === next.command?.start && current.command?.query === next.command?.query && current.skill?.start === next.skill?.start && current.skill?.query === next.skill?.query) return;
    tracked.current = next;
    setMention(next.skill);
    setCommandMention(next.command);
    setCommandStartsDraft(next.command !== null && element.value.slice(0, next.command.start).trim() === "");
    setActive(0);
    if (next.command === null && next.skill === null) setDismissedAt(null);
  }, []);

  const pick = useCallback(
    (suggestion: SlashSuggestion) => {
      const currentMention = suggestion.kind === "command" || suggestion.kind === "chat" ? commandMention
        : suggestion.kind === "draft-command" ? commandMention ?? mention
          : mention;
      if (currentMention === null) return;
      if (suggestion.kind === "chat") {
        const { insert } = suggestion.command;
        const removed = removeSlashCommand(textInput.value, currentMention);
        const text = insert === undefined ? removed.text
          : `${removed.text.slice(0, removed.caret)}${insert}${removed.text.slice(removed.caret)}`;
        const caret = removed.caret + (insert?.length ?? 0);
        flushSync(() => textInput.setInput(text));
        tracked.current = { command: null, skill: null };
        setMention(null);
        setCommandMention(null);
        setDismissedAt(null);
        const textarea = textareaRef.current;
        textarea?.focus();
        textarea?.setSelectionRange(caret, caret);
        if (insert !== undefined && textarea !== null) onInserted({ currentTarget: textarea });
        else onChatCommand?.(suggestion.command);
        return;
      }
      if (suggestion.kind === "command") {
        if (suggestion.command.disabled === true) {
          setAnnouncement(suggestion.command.description);
          return;
        }
        const removed = removeSlashCommand(textInput.value, currentMention);
        textInput.setInput(removed.text);
        onGoalCommand?.(suggestion.command);
        requestAnimationFrame(() => textareaRef.current?.setSelectionRange(removed.caret, removed.caret));
        tracked.current = { command: null, skill: null };
        setMention(null);
        setCommandMention(null);
        setDismissedAt(null);
        textareaRef.current?.focus();
        return;
      }
      const applied = applySkillMention(
        textInput.value,
        currentMention,
        suggestion.kind === "draft-command" ? suggestion.command.id : suggestion.skill.slug
      );
      textInput.setInput(applied.text);
      tracked.current = { command: null, skill: null };
      setMention(null);
      setCommandMention(null);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const textarea = textareaRef.current;
        textarea?.focus();
        textarea?.setSelectionRange(applied.caret, applied.caret);
      });
    },
    [commandMention, mention, onChatCommand, onGoalCommand, onInserted, textInput, textareaRef]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (!open) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive(stepHighlight(index, event.key, matches.length, "composer-slash"));
        return;
      }
      if (event.key === "Tab") {
        if (activeMention !== null) setDismissedAt(activeMention.start);
        return;
      }
      const picksSuggestion = event.key === "Enter"
        && !event.altKey
        && !event.ctrlKey
        && !event.metaKey
        && !event.shiftKey;
      if (picksSuggestion) {
        const selected = matches[index];
        event.preventDefault();
        pick(selected);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (activeMention !== null) setDismissedAt(activeMention.start);
      }
    },
    [activeMention, index, matches, open, pick]
  );

  return {
    active: index,
    matches,
    announcement,
    onCaretMoved: useCallback(
      (event: SyntheticEvent<HTMLElement>) => track(event.currentTarget as ComposerInputElement),
      [track]
    ),
    onChange: useCallback(
      (event: { currentTarget: ComposerInputElement }) => track(event.currentTarget),
      [track]
    ),
    onKeyDown,
    open,
    pick,
    setActive
  };
}

function useAgentMenu({
  textareaRef,
  textInput
}: {
  textareaRef: RefObject<ComposerInputElement | null>;
  textInput: { setInput: (value: string) => void; value: string };
}) {
  const [mention, setMention] = useState<AgentMention | null>(null);
  const [agents, setAgents] = useState<readonly Agent[]>([]);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const tracked = useRef<AgentMention | null>(null);
  const { showToast } = useToast();

  const matches = useMemo(
    () => (mention === null ? [] : matchAgents(agents, mention.query)),
    [agents, mention]
  );
  // A whole handle and a space, as a dropped agent leaves, is a finished mention rather than one being typed.
  const finished = mention !== null && /\s$/.test(mention.query)
    && agents.some((agent) => agentHandle(agent.name) === mention.query.trimEnd());
  const open = mention !== null && mention.start !== dismissedAt && !finished && matches.length > 0;
  const index = Math.min(active, Math.max(matches.length - 1, 0));

  // Agents change outside this composer, so every opening refetches rather
  // than trusting a list captured at mount. mention->null->mention is a new
  // opening even at the same start position.
  const mentionStart = mention?.start ?? null;
  useEffect(() => {
    let stale = false;
    void listAgents().then((list) => {
      if (!stale) setAgents(list);
    }).catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [mentionStart]);

  const track = useCallback((element: ComposerInputElement) => {
    const caret = element.selectionStart ?? element.value.length;
    let next = agentMentionAt(element.value, caret);
    if (next !== null) {
      for (const atom of element.querySelectorAll("[data-mention-value]")) {
        const range = document.createRange();
        range.selectNodeContents(element);
        range.setEndBefore(atom);
        if (composerNodeText(range.cloneContents()).length === next.start) { next = null; break; }
      }
    }
    const current = tracked.current;
    if (current?.start === next?.start && current?.query === next?.query) return;
    tracked.current = next;
    setMention(next);
    setActive(0);
    if (next === null) setDismissedAt(null);
  }, []);

  const pick = useCallback(
    (agent: Agent) => {
      if (mention === null) return;
      // Picked again, the agent is not added twice: the `@` being typed goes and the draft says why.
      const without = textInput.value.slice(0, mention.start) + textInput.value.slice(mention.start + 1 + mention.query.length);
      const repeated = agentNameMentioned(agent.name, without, agent.legacyName);
      const applied = repeated ? { text: without, caret: mention.start } : applyAgentMention(textInput.value, mention, agent.name);
      flushSync(() => {
        textInput.setInput(applied.text);
        tracked.current = null;
        setMention(null);
        setDismissedAt(null);
      });
      const textarea = textareaRef.current;
      textarea?.focus();
      textarea?.setSelectionRange(applied.caret, applied.caret);
      if (repeated) showToast(agentAlreadyMentionedNotice(agent.name), "info");
    },
    [mention, showToast, textInput, textareaRef]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (!open) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive(stepHighlight(index, event.key, matches.length, "composer-agent"));
        return;
      }
      if (event.key === "Tab") {
        if (mention !== null) setDismissedAt(mention.start);
        return;
      }
      if (event.key === "Enter" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        const selected = matches[index];
        event.preventDefault();
        pick(selected);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (mention !== null) setDismissedAt(mention.start);
      }
    },
    [index, matches, mention, open, pick]
  );

  return {
    active: index,
    agents,
    matches,
    onCaretMoved: useCallback(
      (event: SyntheticEvent<HTMLElement>) => track(event.currentTarget as ComposerInputElement),
      [track]
    ),
    onChange: useCallback(
      (event: { currentTarget: ComposerInputElement }) => track(event.currentTarget),
      [track]
    ),
    onKeyDown,
    open,
    pick,
    setActive
  };
}

/**
 * An agent dragged from the agents list and dropped anywhere on the chat is
 * mentioned at the end of the draft. A drop on the input itself is placed at
 * the caret by the editor instead.
 */
function useAgentDrop({
  fileDrop,
  textareaRef,
  textInput
}: {
  fileDrop: ComposerFileDrop | undefined;
  textareaRef: RefObject<ComposerInputElement | null>;
  textInput: { setInput: (value: string) => void; value: string };
}) {
  const { showToast } = useToast();
  const latest = useRef({ fileDrop, showToast, textInput });
  latest.current = { fileDrop, showToast, textInput };
  const enabled = fileDrop !== undefined;
  useEffect(() => {
    if (!enabled) return;
    let shown: DraggedAgent | null = null;
    const show = (agent: DraggedAgent | null) => {
      if (shown?.agentId === agent?.agentId) return;
      shown = agent;
      latest.current.fileDrop?.onAgentDragChange?.(agent);
    };
    const accepts = (event: DragEvent) => {
      const region = latest.current.fileDrop?.region();
      const input = textareaRef.current;
      return isAgentDrag(event.dataTransfer) && region != null && event.target instanceof Node && region.contains(event.target)
        && input !== null && input.getAttribute("aria-disabled") !== "true" && input.getAttribute("aria-readonly") !== "true";
    };
    const onDragOver = (event: DragEvent) => {
      if (!accepts(event)) {
        show(null);
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      show(draggedAgent());
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) show(null);
    };
    const onDrop = (event: DragEvent) => {
      show(null);
      if (event.defaultPrevented || !accepts(event)) return;
      const agent = readAgentDrag(event.dataTransfer);
      if (agent === null) return;
      event.preventDefault();
      const { value, setInput } = latest.current.textInput;
      if (agentNameMentioned(agent.name, value, agent.legacyName)) {
        latest.current.showToast(agentAlreadyMentionedNotice(agent.name), "info");
        return;
      }
      const next = `${/\S$/.test(value) ? `${value} ` : value}@${agentHandle(agent.name)} `;
      flushSync(() => setInput(next));
      const input = textareaRef.current;
      input?.focus();
      input?.setSelectionRange(next.length, next.length);
    };
    const onDragEnd = () => show(null);
    const listeners: [string, (event: DragEvent) => void, boolean][] = [
      ["dragenter", onDragOver, false],
      ["dragover", onDragOver, false],
      ["dragleave", onDragLeave, false],
      ["drop", onDrop, false],
      ["dragend", onDragEnd, true]
    ];
    for (const [type, listener, capture] of listeners) document.addEventListener(type, listener as EventListener, capture);
    return () => {
      for (const [type, listener, capture] of listeners) document.removeEventListener(type, listener as EventListener, capture);
      show(null);
    };
  }, [enabled, textareaRef]);
}

/**
 * The skills the draft's slash can complete to, above the composer so it opens
 * over the transcript rather than pushing the box the member is typing in. Each
 * row is the skill's name and the situation its description names, because a
 * list of slugs is not a choice.
 */
type SlashSuggestion =
  | { readonly kind: "chat"; readonly command: ChatCommand }
  | { readonly kind: "command"; readonly command: GoalSlashCommand }
  | { readonly kind: "draft-command"; readonly command: DraftSlashCommand }
  | { readonly kind: "skill"; readonly skill: Skill };

/**
 * A built-in command that completes into the draft rather than acting the
 * moment it is picked, because what follows the word is the point of it.
 */
interface DraftSlashCommand {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}

const NO_CHAT_COMMANDS: readonly ChatCommand[] = [];

const FEEDBACK_SLASH_COMMAND: DraftSlashCommand = {
  id: FEEDBACK_COMMAND,
  label: `/${FEEDBACK_COMMAND}`,
  description: FEEDBACK_COMMAND_DESCRIPTION
};

function SkillMenu({
  active,
  matches,
  onHover,
  onPick
}: {
  active: number;
  matches: readonly SlashSuggestion[];
  onHover: (index: number) => void;
  onPick: (suggestion: SlashSuggestion) => void;
}) {
  const fit = usePopoverHeight<HTMLDivElement>();
  const list = useListTop<HTMLDivElement>(matches);
  const rows = matches.map((suggestion, position) => ({ ...slashRow(suggestion), position, suggestion }));
  // Groups follow the rows' order, so a group drawn first holds the rows the arrow keys reach first.
  const groups = [...new Set(rows.map((row) => row.group))]
    .map((group) => ({ label: CHAT_COMMAND_GROUP_LABELS[group], rows: rows.filter((row) => row.group === group) }));
  return (
    <div aria-label="Commands and skills" className={cn("absolute bottom-full z-20 mb-2 flex flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[var(--puffle-shadow)]", composerInset)} ref={fit.ref} role="listbox" style={fit.style}>
      <div className="min-h-0 overflow-y-auto py-1" ref={list}>
        {groups.map((group) => (
          <div key={group.label} role="group" aria-label={group.label}>
            <p className="px-4 pb-1 pt-2 text-muted-foreground text-chip">{group.label}</p>
            {group.rows.map((row) => (
              <div
                aria-disabled={row.disabled}
                // Named by what a member types, so `/goal` finds the Goal row.
                aria-label={`${row.command} ${row.description}`}
                aria-selected={row.position === active}
                className={cn(
                  "mx-1 flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-1.5 text-left text-sm",
                  row.position === active && "bg-muted",
                  row.disabled && "cursor-default opacity-60"
                )}
                id={`composer-slash-${row.position}`}
                key={row.key}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPick(row.suggestion);
                }}
                onMouseEnter={() => onHover(row.position)}
                role="option"
                title={row.description}
              >
                <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4">{row.icon}</span>
                <span className="shrink-0 font-medium">{row.name}</span>
                <span className="min-w-0 truncate text-muted-foreground">{row.description}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** What one `/` menu row shows: the icon, the name a member reads, and what picking it does. */
function slashRow(suggestion: SlashSuggestion): {
  key: string;
  /** What a member types for it, such as `/goal pause`. */
  command: string;
  group: ChatCommandGroup | "skills";
  icon: ReactNode;
  name: string;
  description: string;
  disabled: boolean;
} {
  switch (suggestion.kind) {
    case "chat":
      return { key: suggestion.command.id, command: `/${suggestion.command.id}`, group: suggestion.command.group, icon: <ChatCommandIcon id={suggestion.command.id} />, name: suggestion.command.name, description: suggestion.command.description, disabled: false };
    case "command":
      return { key: suggestion.command.id, command: suggestion.command.label, group: "actions", icon: <TargetIcon />, name: commandName(suggestion.command.label), description: suggestion.command.description, disabled: suggestion.command.disabled === true };
    case "draft-command":
      return { key: suggestion.command.id, command: suggestion.command.label, group: "actions", icon: <ChatIcon />, name: commandName(suggestion.command.label), description: suggestion.command.description, disabled: false };
    case "skill":
      return { key: `skill:${suggestion.skill.slug}`, command: `/${suggestion.skill.slug}`, group: "skills", icon: <BookIcon />, name: suggestion.skill.slug, description: suggestion.skill.description, disabled: false };
  }
}

/** `/goal pause` reads as "Goal pause" beside the other named rows. */
function commandName(label: string): string {
  const words = label.replace(/^\//, "");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * The agents the draft's `@` can complete to, above the composer like the
 * skills menu. Each row is the handle the member sends and the name behind it.
 */
function AgentMenu({
  active,
  matches,
  onHover,
  onPick
}: {
  active: number;
  matches: readonly Agent[];
  onHover: (index: number) => void;
  onPick: (agent: Agent) => void;
}) {
  const fit = usePopoverHeight<HTMLDivElement>(296);
  const list = useListTop<HTMLDivElement>(matches);
  return (
    <div id="composer-agent-options" aria-label="Agents" className={cn("absolute bottom-full z-20 mb-2 flex flex-col overflow-hidden rounded-xl border border-border bg-popover shadow-[var(--puffle-shadow)]", composerInset)} ref={fit.ref} role="listbox" style={fit.style}>
      <div className="flex h-10 shrink-0 items-center px-4 text-muted-foreground text-caption">
        <span>Agents</span>
      </div>
      <div className="min-h-0 overflow-y-auto py-1" ref={list}>
        {matches.map((agent, position) => (
          <div
            aria-selected={position === active}
            id={`composer-agent-${position}`}
            className={cn("mx-1 flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left text-sm", position === active && "bg-muted")}
            key={agent.agentId}
            onMouseDown={(event) => {
              event.preventDefault();
              onPick(agent);
            }}
            onMouseEnter={() => onHover(position)}
            role="option"
          >
            <AgentMarkFor agentId={agent.agentId} agent={agent} className="size-[26px]" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{agent.name}</span>
              {agent.description && <span className="truncate text-caption text-puffle-muted">{agent.description}</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Opens the hidden file input `PromptInput` already renders and keeps in sync. */
/** While held for a restoring draft it keeps its look but takes no files, so none can displace a saved one. */
function AttachFileButton({ disabled, holding = false }: { disabled: boolean; holding?: boolean }) {
  const attachments = usePromptInputAttachments();

  return (
    <Hint label="Attach a file">
      <PromptInputButton
        aria-label="Attach a file"
        className="composer-attach-button rounded-full"
        disabled={disabled}
        onClick={() => { if (!holding) attachments.openFileDialog(); }}
        type="button"
      >
        <PlusIcon className="size-4" />
      </PromptInputButton>
    </Hint>
  );
}

interface UploadProgress {
  readonly state: (id: string) => string | undefined;
  readonly error: (id: string) => string | undefined;
  readonly retryable: (id: string) => boolean;
  readonly retryUpload: (id: string) => void;
}

/**
 * A card's upload state: preparation and upload run in the background, so the
 * card is a skeleton until its file is up, and a failure the member can act on
 * says so. A failure no retry can fix has no Retry action.
 */
function UploadStatus({ id, uploads }: { readonly id: string; readonly uploads: UploadProgress }) {
  const state = uploads.state(id);
  if (state === undefined || state === "ready") return null;
  if (state === "failed") {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 rounded-lg border border-destructive/60 bg-background/85 px-1.5 text-center">
        <span className="line-clamp-3 text-[10px] leading-tight text-destructive">{uploads.error(id) ?? "Upload failed."}</span>
        {uploads.retryable(id) ? (
          <button
            className="cursor-pointer rounded bg-background px-1.5 py-0.5 text-[10px] font-medium text-foreground shadow-sm ring-1 ring-border hover:bg-muted"
            onClick={() => uploads.retryUpload(id)}
            type="button"
          >
            Retry
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <>
      <Skeleton className="absolute inset-0 size-full rounded-none" />
      <span className="sr-only">Uploading</span>
    </>
  );
}

/**
 * Attachments as cards of one size: images and videos show themselves, a PDF
 * its first page, any other file its icon and name.
 */
function AttachmentStrip({
  imageUploads,
  generalUploads,
  onRemove
}: {
  readonly imageUploads?: ChatImageUploads;
  readonly generalUploads?: ChatFileUploads;
  readonly onRemove?: () => void;
}) {
  const attachments = usePromptInputAttachments();
  if (attachments.files.length === 0) return null;

  return (
    <div className="flex w-full flex-wrap justify-start gap-2 px-3 pt-3">
      {attachments.files.map((file) => {
        const image = file.mediaType.startsWith("image/");
        const uploads = image ? imageUploads : generalUploads;
        return (
          <AttachmentCard
            file={file}
            key={file.id}
            onRemove={() => {
              uploads?.detach(file.id);
              attachments.remove(file.id);
              onRemove?.();
            }}
            status={uploads !== undefined && file.managed === true ? <UploadStatus id={file.id} uploads={uploads} /> : undefined}
          />
        );
      })}
    </div>
  );
}

function attachMessage(code: "accept" | "folder" | "max_file_size" | "max_files" | "unprepared"): string {
  if (code === "folder") return "Folders cannot be attached. Drop the files inside it instead.";
  if (code === "accept") return "The selected model does not accept this attachment type. Remove the attachment or choose a compatible model.";
  if (code === "max_file_size") return "That file is too large for Puffle to open. Try one under 10 GB.";
  if (code === "unprepared") return "Puffle could not shrink that image enough to look at it. Try a smaller one, or a png or jpeg.";
  return `Up to ${MAX_ATTACHMENTS} attachments per message.`;
}

/** A receipt arriving after reload retires only the restored copy of that send. */
function AcceptedDraftReceiver({ draftKey, initialDraft, acceptedText, quoteChanged, onAccepted }: {
  draftKey: string;
  initialDraft: string;
  acceptedText?: string;
  quoteChanged: boolean;
  onAccepted: () => void;
}) {
  const { textInput } = usePromptInputController();
  const handled = useRef(false);
  useEffect(() => {
    if (handled.current || acceptedText === undefined || initialDraft !== acceptedText) return;
    handled.current = true;
    if (quoteChanged || textInput.value !== initialDraft) return;
    textInput.clear();
    onAccepted();
    clearDraft(draftKey);
  }, [acceptedText, draftKey, initialDraft, onAccepted, quoteChanged, textInput]);
  return null;
}

/** The shell outlives a replay's Eve store and retains the original File bytes. */
function DraftHandoffKeeper({ draftKey, handoff, ready, quote, notice, input, imageUploads, generalUploads }: {
  draftKey: string;
  handoff: RefObject<ComposerHandoff | null>;
  ready: boolean;
  quote: ComposerHandoff["quote"];
  notice: string | null;
  input: RefObject<ComposerInputElement | null>;
  imageUploads?: ChatImageUploads;
  generalUploads?: ChatFileUploads;
}) {
  const { attachments, textInput } = usePromptInputController();
  useLayoutEffect(() => {
    if (!ready) return;
    handoff.current = {
      draftKey,
      text: textInput.value,
      files: attachments.files.flatMap(file => {
        const source = attachments.sourceFile?.(file.id);
        return source === undefined ? [] : [source];
      }),
      quote,
      notice,
      input: input.current,
      releaseFiles: () => {
        for (const file of attachments.files) {
          if (file.mediaType.startsWith("image/")) imageUploads?.detach(file.id);
          else generalUploads?.detach(file.id);
        }
      }
    };
  }, [attachments, draftKey, handoff, input, quote, notice, ready, textInput.value, imageUploads, generalUploads]);
  return null;
}

/** Mirrors the provider's text into session storage; renders nothing. */
function DraftKeeper({
  draftKey,
  preserveEmpty,
  fileDraft,
  filesRestored,
  keepEmpty = false,
  onError
}: {
  draftKey: string;
  preserveEmpty: RefObject<boolean>;
  fileDraft?: ComposerFileDraft;
  filesRestored: boolean;
  keepEmpty?: boolean;
  onError?: (message: string) => void;
}) {
  const { textInput, attachments } = usePromptInputController();
  const text = textInput.value;

  useLayoutEffect(() => {
    if (!filesRestored) return;
    fileDraft?.onChange(text, attachments.files.flatMap(file => {
      const original = attachments.sourceFile?.(file.id);
      return original === undefined ? [] : [original];
    }), preserveEmpty.current);
  }, [attachments, fileDraft, filesRestored, preserveEmpty, text]);

  useEffect(() => {
    if (fileDraft?.restoring) return;
    const key = draftStorageKey(draftKey);
    try {
      if (text.length > 0 || keepEmpty) window.sessionStorage.setItem(key, text);
      else if (!preserveEmpty.current) window.sessionStorage.removeItem(key);
    } catch (cause) {
      if (onError === undefined) throw cause;
      onError("The edit draft could not be saved. Keep this page open.");
    }
  }, [draftKey, fileDraft?.restoring, keepEmpty, onError, preserveEmpty, text]);

  return null;
}

function draftStorageKey(draftKey: string): string {
  return `console-draft:${draftKey}`;
}

function draftQuoteStorageKey(draftKey: string): string {
  return `console-draft-quote:${draftKey}`;
}

function readDraftQuote(draftKey: string): { id: number; text: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const quote: unknown = JSON.parse(window.sessionStorage.getItem(draftQuoteStorageKey(draftKey)) ?? "null");
    return quote !== null && typeof quote === "object"
      && "text" in quote && typeof quote.text === "string" && quote.text.length > 0
      // Fresh selections start at one in each workspace. A restored quote must
      // not share their identity when an older send finishes after a reload.
      ? { id: 0, text: quote.text } : null;
  } catch {
    return null;
  }
}

function draftImagesStorageKey(draftKey: string): string {
  return `console-draft-images:${draftKey}`;
}

type DraftAttachmentMetadata = ComposerAttachment & { readonly draftFileIdentity?: string };
const draftFileIdentities = new WeakMap<File, string>();

function draftAttachmentMetadata(attachment: DraftAttachmentMetadata): DraftAttachmentMetadata {
  const { filename, mediaType, url } = attachment;
  const metadata = { ...(filename === undefined ? {} : { filename }), mediaType, url };
  if (url !== "") return metadata;
  let identity = attachment.draftFileIdentity;
  if (attachment.file instanceof File) {
    identity = draftFileIdentities.get(attachment.file);
    if (identity === undefined) {
      identity = crypto.randomUUID();
      draftFileIdentities.set(attachment.file, identity);
    }
  }
  return identity === undefined ? metadata : { ...metadata, draftFileIdentity: identity };
}

/**
 * Puts a message's exact draft back in session storage on behalf of a chat
 * about to roll over: the rollover can remount the composer before its own
 * failure path restores the text and attachments.
 */
export function keepDraft(
  draftKey: string,
  text: string,
  attachments: readonly ComposerAttachment[] = []
): void {
  // Browser Files are live references, not JSON. Persist only display metadata
  // and data URLs; rejected sends retain their real Files in the recovery copy.
  const savedAttachments = attachments.map(draftAttachmentMetadata);
  try {
    window.sessionStorage.setItem(draftStorageKey(draftKey), text);
  } catch {
    // The mounted composer still receives the in-memory recovery copy.
  }
  try {
    // An explicit empty selection differs from missing storage: a late retry
    // must not bring back files the user removed from the saved draft.
    window.sessionStorage.setItem(draftImagesStorageKey(draftKey), JSON.stringify(savedAttachments));
  } catch {
    // Quota may prevent adding a new image. Keep previously saved images only
    // when all of them are still selected; a removed image must not return.
    const previous = readDraftImages(draftKey);
    const selected = new Map<string, number>();
    for (const image of savedAttachments) {
      const key = JSON.stringify(image);
      selected.set(key, (selected.get(key) ?? 0) + 1);
    }
    const removed = previous.some((image) => {
      const key = JSON.stringify(image);
      const remaining = selected.get(key) ?? 0;
      if (remaining === 0) return true;
      selected.set(key, remaining - 1);
      return false;
    });
    if (previous.length === 0 || removed) {
      clearDraftImages(draftKey);
    }
  }
}

/** Gives a refused new-chat send a fresh receipt without losing its input. */
export function moveDraftForRetry(
  oldKey: string,
  newKey: string,
  fallback?: { text: string; attachments: readonly ComposerAttachment[] }
): { text: string; attachments: readonly ComposerAttachment[] } {
  const storedText = window.sessionStorage.getItem(draftStorageKey(oldKey));
  const storedImages = window.sessionStorage.getItem(draftImagesStorageKey(oldKey));
  let useLiveAttachments = storedImages === null;
  if (storedImages !== null && fallback !== undefined) {
    try {
      const saved = JSON.parse(storedImages) as ComposerAttachment[];
      useLiveAttachments = JSON.stringify(saved.map(draftAttachmentMetadata))
        === JSON.stringify(fallback.attachments.map(draftAttachmentMetadata));
    } catch {
      useLiveAttachments = true;
    }
  }
  const submission = {
    text: storedText ?? fallback?.text ?? "",
    // A rejected send's live copy retains general-file bytes, which cannot be
    // recovered from JSON. Newer saved edits still own the selected file set.
    attachments: useLiveAttachments && fallback !== undefined
      ? fallback.attachments : readDraftImages(oldKey)
  };
  keepDraft(newKey, submission.text, submission.attachments);
  clearDraft(oldKey);
  return submission;
}

/** Retires the reload copy once transport has taken ownership of the send. */
export function clearDraft(draftKey: string): void {
  window.sessionStorage.removeItem(draftStorageKey(draftKey));
  window.sessionStorage.removeItem(draftQuoteStorageKey(draftKey));
  clearDraftImages(draftKey);
}

function clearDraftImages(draftKey: string): void {
  window.sessionStorage.removeItem(draftImagesStorageKey(draftKey));
}

export function settleAcceptedDraft(draftKey: string, submittedText: string, sessionId: string): void {
  if (typeof window === "undefined") return;
  const sourceKey = draftStorageKey(draftKey);
  const sourceImagesKey = draftImagesStorageKey(draftKey);
  const stored = window.sessionStorage.getItem(sourceKey);
  const storedImages = window.sessionStorage.getItem(sourceImagesKey);
  if (stored === null && storedImages === null) return;
  if (stored === submittedText) {
    clearDraft(draftKey);
    return;
  }
  /**
   * A draft left in storage is not always unsent typing: a message
   * dispatched while the chat was still a draft keeps its draft until the
   * send settles, so the same text can already live in a pending dispatch.
   * Migrating that copy under the session would resurrect a message the
   * chat already owns as a stale composer draft.
   */
  if (stored !== null && deliveredElsewhere(draftKey, sessionId, stored)) {
    window.sessionStorage.removeItem(sourceKey);
    window.sessionStorage.removeItem(sourceImagesKey);
    return;
  }
  if (stored !== null) window.sessionStorage.setItem(draftStorageKey(sessionId), stored);
  if (storedImages !== null) {
    window.sessionStorage.setItem(draftImagesStorageKey(sessionId), storedImages);
  }
  window.sessionStorage.removeItem(sourceKey);
  window.sessionStorage.removeItem(sourceImagesKey);
}

/**
 * Whether a dispatch still in flight already holds this exact text: its
 * pending record moves from the draft key to the session key when the
 * session lands, so both are read. The queue is deliberately not consulted:
 * an identical queued text proves only that the same words were queued, not
 * that the draft was sent, and a dispatch record exists only while the send
 * is actually in flight.
 */
function deliveredElsewhere(draftKey: string, sessionId: string, stored: string): boolean {
  const trimmed = stored.trim();
  const pending = readPendingChatMessage(sessionId, draftKey);
  return pending !== null && (pending.text === trimmed || pending.submittedText === stored);
}

function readDraft(draftKey: string): string {
  if (typeof window === "undefined") return "";
  return window.sessionStorage.getItem(draftStorageKey(draftKey)) ?? "";
}

function readDraftImages(draftKey: string, originals: readonly ComposerAttachment[] = []): readonly ComposerAttachment[] {
  if (typeof window === "undefined") return [];
  const stored = window.sessionStorage.getItem(draftImagesStorageKey(draftKey));
  if (stored === null) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((candidate): candidate is ComposerAttachment => {
      if (typeof candidate !== "object" || candidate === null) return false;
      const attachment = candidate as Partial<ComposerAttachment>;
      return (attachment.filename === undefined || typeof attachment.filename === "string")
        && typeof attachment.mediaType === "string"
        && typeof attachment.url === "string"
        && attachment.url.startsWith("data:");
    }).map((attachment) => {
      const index = "draftOriginalIndex" in attachment ? attachment.draftOriginalIndex : undefined;
      const original = typeof index === "number" && Number.isInteger(index) ? originals[index] : undefined;
      return original !== undefined && original.filename === attachment.filename
        && original.mediaType === attachment.mediaType && original.url === attachment.url
        ? original : draftAttachmentMetadata(attachment);
    });
  } catch {
    return [];
  }
}
