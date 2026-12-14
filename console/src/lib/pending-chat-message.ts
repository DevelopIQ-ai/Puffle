import type { TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { TranscriptMessage as EveMessage, TranscriptPart as EveMessagePart } from "./transcript-message";
import { messageDeliveryIds, messageText, type ChatHydration, type ComposerAttachment } from "./eve-chat";
import { attachedFilesInMessage, withoutAttachedFileMarkers } from "../../../agent/lib/chat-file-markers.ts";
import { isGoalDispatchMarker } from "../../../agent/lib/goal-dispatch-marker.ts";
import { isRuntimeAuthoredMessage } from "../../../agent/lib/message-provenance.ts";
import { attachedImagesInMessage, userMessageWithoutAttachedImageMarkers } from "./chat-image-attachments";
import { parseAttachmentReferences, parseDriveFileReferences } from "../../../agent/lib/file-upload-contract.ts";

/** A message Eve accepted locally but whose durable transcript may still lag. */
export interface PendingChatMessage {
  /** A completed transcript confirmed this copy; retain it only for display recovery. */
  readonly settled?: boolean;
  /** A transport failure left this browser unable to determine whether Eve accepted the send. */
  readonly unconfirmed?: boolean;
  /** The current session's next durable event index when this send began. */
  readonly afterStreamIndex?: number;
  /** Browser-local identity that distinguishes concurrent sends at one stream boundary. */
  readonly deliveryId?: string;
  /** This draft targets a saved-agent invocation rather than an Eve message. */
  readonly agentInvocation?: true;
  /** Sent into a running turn, so Eve places it before that turn's reply. */
  readonly steer?: true;
  /** This browser identity was sent to Eve before awaiting HTTP acceptance. */
  readonly deliveryIdSent?: true;
  /** Eve's accepted delivery identity, used to prove a replay belongs to this send. */
  readonly eveDeliveryId?: string;
  readonly attachments: readonly ComposerAttachment[];
  /** URL-free attachment identity retained when browser storage drops attachment data. */
  readonly attachmentSignatures?: readonly PendingChatAttachmentSignature[];
  /** The last durable user row visible before this send, or null for the first one. */
  readonly previousUserMessageId?: string | null;
  /** The complete visible transcript tail at submission, including assistant-only activity. */
  readonly sentAfterMessageId?: string | null;
  /**
   * The last stored-history user row visible when this send went out, or null
   * when none existed. Its durable copy can only land after that row, so an
   * older row repeating the text is not proof.
   */
  readonly sentAfterStoredMessageId?: string | null;
  /** A bounded local receipt while Eve records a newly created Goal Mode chat. */
  readonly goalBootstrapUntil?: number;
  /** The Eve session that owned this submission when it left the composer. */
  readonly sourceSessionId?: string;
  /** The exact composer text before trimming or quoting. */
  readonly submittedText?: string;
  readonly text: string;
  readonly turnId?: string;
}

/** A text-only submission that may have reached Eve before this tab reloaded. */
export interface PendingDraftAttempt {
  /** The current session's next durable event index before the composer submitted. */
  readonly afterStreamIndex: number;
  /** Distinguishes this submission from a later attempt with the same text. */
  readonly deliveryId: string;
  /** The exact composer text to clear only after the matching receipt arrives. */
  readonly submittedText: string;
  /** The normalized message text Eve receives. */
  readonly text: string;
}

/** A new chat whose first send began before Eve assigned its durable session id. */
export interface PendingDraftChatIdentity {
  /** Browser time used only to retire sends whose registration never reached the server. */
  readonly createdAt?: string;
  readonly draftKey: string;
  /** A URL-free safety copy that can rebuild a separately lost pending-message row. */
  readonly message: PendingChatMessage;
  /** Hidden from navigation while a timed-out receipt remains recoverable. */
  readonly recoveryOnly?: boolean;
  /** Eve's exact session id once the live draft has been assigned one. */
  readonly sessionId?: string;
  /** The exact composer text that opened the draft before trimming or quoting. */
  readonly submittedText?: string;
}

export interface PendingChatAttachmentSignature {
  readonly digest?: string;
  readonly attachmentId?: string;
  readonly filename?: string;
  readonly mediaType: string;
}

const STORAGE_PREFIX = "console-pending-message:";
const RETAINED_STORAGE_PREFIX = "console-retained-pending-messages:";
const DRAFT_STORAGE_PREFIX = "console-pending-drafts:";
const DRAFT_ATTEMPT_STORAGE_PREFIX = "console-pending-draft-attempt:";

export function pendingChatMessageStorageKey(chatKey: string): string {
  return `${STORAGE_PREFIX}${chatKey}`;
}

export function pendingDraftAttemptStorageKey(chatKey: string): string {
  return `${DRAFT_ATTEMPT_STORAGE_PREFIX}${chatKey}`;
}

/** Reads the text-only handoff marker created before the browser can reload. */
export function readPendingDraftAttempt(...chatKeys: readonly (string | undefined)[]): PendingDraftAttempt | null {
  if (typeof window === "undefined") return null;
  for (const chatKey of chatKeys) {
    if (chatKey === undefined) continue;
    try {
      const stored = window.sessionStorage.getItem(pendingDraftAttemptStorageKey(chatKey));
      if (stored === null) continue;
      const parsed = parsePendingDraftAttempt(stored);
      if (parsed !== null) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/** Keeps a marker until Eve either confirms this exact text or the send settles. */
export function keepPendingDraftAttempt(chatKey: string, attempt: PendingDraftAttempt): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.sessionStorage.setItem(pendingDraftAttemptStorageKey(chatKey), JSON.stringify(attempt));
    return true;
  } catch {
    return false;
  }
}

/** Removes only the same attempt, never a newer submission under this chat key. */
export function clearPendingDraftAttempt(chatKey: string, deliveryId?: string): void {
  if (typeof window === "undefined") return;
  try {
    if (deliveryId !== undefined && readPendingDraftAttempt(chatKey)?.deliveryId !== deliveryId) return;
    window.sessionStorage.removeItem(pendingDraftAttemptStorageKey(chatKey));
  } catch {
    // The ordinary draft remains available when session storage is unavailable.
  }
}

/** Moves the marker from a first-turn draft key to Eve's assigned session key. */
export function movePendingDraftAttempt(from: string, to: string): PendingDraftAttempt | null {
  if (from === to) return readPendingDraftAttempt(to);
  const attempt = readPendingDraftAttempt(from);
  if (attempt === null) return readPendingDraftAttempt(to);
  if (!keepPendingDraftAttempt(to, attempt)) return attempt;
  clearPendingDraftAttempt(from, attempt.deliveryId);
  return attempt;
}

/** Reads reload recovery records for one verified tenant identity. */
export function readPendingDraftChats(tenantKey: string): PendingDraftChatIdentity[] {
  if (typeof window === "undefined") return [];
  try {
    const stored = window.sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${tenantKey}`);
    if (stored === null) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parsePendingDraftChatIdentity)
      .filter((draft): draft is PendingDraftChatIdentity => draft !== null);
  } catch {
    return [];
  }
}

/** Replaces reload recovery records for one verified tenant identity. */
export function keepPendingDraftChats(
  tenantKey: string,
  drafts: readonly PendingDraftChatIdentity[]
): boolean {
  if (typeof window === "undefined") return false;
  const key = `${DRAFT_STORAGE_PREFIX}${tenantKey}`;
  try {
    if (drafts.length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(drafts));
    return true;
  } catch {
    return false;
  }
}

/** Reads the first valid pending message stored under the supplied chat keys. */
export function readPendingChatMessage(...chatKeys: readonly (string | undefined)[]): PendingChatMessage | null {
  if (typeof window === "undefined") return null;
  for (const chatKey of chatKeys) {
    if (chatKey === undefined) continue;
    let stored: string | null;
    try {
      stored = window.sessionStorage.getItem(pendingChatMessageStorageKey(chatKey));
    } catch {
      return null;
    }
    if (stored === null) continue;
    const parsed = parseStoredPendingChatMessage(stored);
    if (parsed !== null) return parsed;
  }
  return null;
}

/**
 * Keeps the accepted message through a remount. Attachments are dropped only when
 * their data urls exceed browser storage, while the typed text still survives.
 */
export function keepPendingChatMessage(chatKey: string, message: PendingChatMessage): boolean {
  if (typeof window === "undefined") return false;
  const saved = readPendingChatMessage(chatKey);
  if (saved !== null && samePendingChatMessage(saved, message)) message = mergePendingRecovery(saved, message);
  const key = pendingChatMessageStorageKey(chatKey);
  if (isGoalDispatchMarker(message.text)) {
    clearPendingChatMessage(chatKey);
    return false;
  }
  try {
    window.sessionStorage.setItem(key, JSON.stringify({
      ...message,
      attachments: [],
      ...(message.attachmentSignatures === undefined && message.attachments.length === 0
        ? {} : { attachmentSignatures: pendingAttachmentSignatures(message) })
    }));
    return true;
  } catch {
    try {
      window.sessionStorage.setItem(key, JSON.stringify({
        ...message,
        attachments: [],
        ...(message.attachmentSignatures === undefined && message.attachments.length === 0
          ? {} : { attachmentSignatures: pendingAttachmentSignatures(message) })
      }));
      return true;
    } catch {
      return false;
    }
  }
}

/** Reads older in-flight sends displaced by a newer same-chat submission. */
export function readRetainedPendingChatMessages(chatKey: string): PendingChatMessage[] {
  if (typeof window === "undefined") return [];
  try {
    const stored = window.sessionStorage.getItem(`${RETAINED_STORAGE_PREFIX}${chatKey}`);
    if (stored === null) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parsePendingChatMessage)
      .filter((pending): pending is PendingChatMessage => pending !== null);
  } catch {
    return [];
  }
}

/** Keeps an older in-flight send when a newer send takes the primary recovery slot. */
export function keepRetainedPendingChatMessage(chatKey: string, message: PendingChatMessage): boolean {
  const retained = readRetainedPendingChatMessages(chatKey);
  const existing = retained.findIndex((pending) => samePendingChatMessage(pending, message));
  const next = existing < 0
    ? [...retained, message]
    : retained.map((pending, index) => index === existing ? mergePendingRecovery(pending, message) : pending);
  return keepRetainedPendingChatMessages(chatKey, next);
}

function mergePendingRecovery(saved: PendingChatMessage, update: PendingChatMessage): PendingChatMessage {
  return {
    ...saved,
    ...update,
    ...(saved.deliveryIdSent === true ? { deliveryIdSent: true } : {}),
    ...(saved.eveDeliveryId === undefined ? {} : { eveDeliveryId: saved.eveDeliveryId }),
    ...(saved.turnId === undefined ? {} : { turnId: saved.turnId }),
    ...(saved.sourceSessionId === undefined ? {} : { sourceSessionId: saved.sourceSessionId }),
    ...(saved.settled === true ? { settled: true } : {}),
    ...(saved.turnId !== undefined || saved.settled === true ? { unconfirmed: undefined } : {})
  };
}

/** Retires one displaced safety copy after durable history proves its delivery. */
export function clearRetainedPendingChatMessage(chatKey: string, message: PendingChatMessage): void {
  const retained = readRetainedPendingChatMessages(chatKey);
  const next = retained.filter((pending) => !samePendingChatMessage(pending, message));
  if (next.length !== retained.length) keepRetainedPendingChatMessages(chatKey, next);
}

/** The session a retained draft was assigned, read from the verified tenant's store. */
export function pendingDraftChatSessionId(tenantKey: string, draftKey: string): string | undefined {
  return readPendingDraftChats(tenantKey)
    .find((draft) => draft.draftKey === draftKey)
    ?.sessionId;
}

/** Moves a draft-named pending message onto the session Eve just assigned. */
export function movePendingChatMessage(from: string, to: string): PendingChatMessage | null {
  if (from === to) return readPendingChatMessage(to);
  const pending = readPendingChatMessage(from);
  const retained = readRetainedPendingChatMessages(from);
  const destination = readPendingChatMessage(to);
  // A newer send can reach the session key before this move does; keep it
  // primary and park the moved copy with the retained ones instead of
  // overwriting the only proof of that delivery.
  const displaced = pending !== null && destination !== null && !samePendingChatMessage(pending, destination);
  if (pending !== null && !displaced && !keepPendingChatMessage(to, pending)) return pending;
  const movedRetained = [...readRetainedPendingChatMessages(to)];
  for (const candidate of displaced ? [pending as PendingChatMessage, ...retained] : retained) {
    const existing = movedRetained.findIndex((message) => samePendingChatMessage(message, candidate));
    if (existing < 0) movedRetained.push(candidate);
    else movedRetained[existing] = candidate;
  }
  if ((retained.length > 0 || displaced) && !keepRetainedPendingChatMessages(to, movedRetained)) return pending;
  clearPendingChatMessage(from);
  clearRetainedPendingChatMessages(from);
  return displaced || pending === null ? destination : pending;
}

export function clearPendingChatMessage(...chatKeys: readonly (string | undefined)[]): void {
  if (typeof window === "undefined") return;
  try {
    for (const chatKey of chatKeys) {
      if (chatKey !== undefined) window.sessionStorage.removeItem(pendingChatMessageStorageKey(chatKey));
    }
  } catch {
    // The live transcript still works when session storage is unavailable.
  }
}

function keepRetainedPendingChatMessages(
  chatKey: string,
  messages: readonly PendingChatMessage[]
): boolean {
  if (typeof window === "undefined") return false;
  const key = `${RETAINED_STORAGE_PREFIX}${chatKey}`;
  try {
    if (messages.length === 0) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, JSON.stringify(messages.map((message) => ({
      ...message,
      attachments: [],
      ...(message.attachmentSignatures === undefined && message.attachments.length === 0
        ? {} : { attachmentSignatures: pendingAttachmentSignatures(message) })
    }))));
    return true;
  } catch {
    try {
      window.sessionStorage.setItem(key, JSON.stringify(messages.map((message) => ({
        ...message,
        attachments: [],
        ...(message.attachmentSignatures === undefined && message.attachments.length === 0
          ? {} : { attachmentSignatures: pendingAttachmentSignatures(message) })
      }))));
      return true;
    } catch {
      return false;
    }
  }
}

function clearRetainedPendingChatMessages(...chatKeys: readonly (string | undefined)[]): void {
  if (typeof window === "undefined") return;
  try {
    for (const chatKey of chatKeys) {
      if (chatKey !== undefined) window.sessionStorage.removeItem(`${RETAINED_STORAGE_PREFIX}${chatKey}`);
    }
  } catch {
    // The live transcript still works when session storage is unavailable.
  }
}

function parsePendingDraftChatIdentity(value: unknown): PendingDraftChatIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const draft = value as Partial<PendingDraftChatIdentity>;
  const validIdentity = typeof draft.draftKey === "string"
    && (draft.createdAt === undefined
      || (typeof draft.createdAt === "string" && Number.isFinite(Date.parse(draft.createdAt))))
    && (draft.recoveryOnly === undefined || typeof draft.recoveryOnly === "boolean")
    && (draft.sessionId === undefined || typeof draft.sessionId === "string")
    && (draft.submittedText === undefined || typeof draft.submittedText === "string");
  if (!validIdentity) return null;
  const message = parsePendingChatMessage(draft.message);
  if (message === null) return null;
  return {
    ...(draft.createdAt === undefined ? {} : { createdAt: draft.createdAt }),
    draftKey: draft.draftKey,
    message,
    ...(draft.recoveryOnly === undefined ? {} : { recoveryOnly: draft.recoveryOnly }),
    ...(draft.sessionId === undefined ? {} : { sessionId: draft.sessionId }),
    ...(draft.submittedText === undefined ? {} : { submittedText: draft.submittedText })
  };
}

/** Whether Eve's replayed stream now contains this locally held message. */
export function pendingMessageReceived(
  hydration: Pick<ChatHydration, "events" | "priorCount" | "session">,
  pending: PendingChatMessage
): boolean {
  return pendingMessageReceivedTurnId(hydration, pending) !== undefined;
}

/** Matches a pre-dispatch text marker only against a post-click Eve receipt. */
export function pendingDraftAttemptReceived(
  hydration: Pick<ChatHydration, "events" | "priorCount" | "session">,
  attempt: PendingDraftAttempt
): boolean {
  return pendingMessageReceived(hydration, {
    afterStreamIndex: attempt.afterStreamIndex,
    attachments: [],
    deliveryId: attempt.deliveryId,
    deliveryIdSent: true,
    text: attempt.text
  });
}

/** Identifies the durable turn that accepted this locally held message. */
export function pendingMessageReceivedTurnId(
  hydration: Pick<ChatHydration, "events" | "priorCount" | "session">,
  pending: PendingChatMessage
): string | undefined {
  if (
    pending.sourceSessionId !== undefined
    && hydration.session.sessionId !== pending.sourceSessionId
  ) return undefined;
  const { events } = hydration;
  const priorCount = Math.min(hydration.priorCount ?? 0, events.length);
  const currentEvents = events.slice(priorCount);
  const firstVisibleStreamIndex = hydration.session.streamIndex - currentEvents.length;
  for (let index = currentEvents.length - 1; index >= 0; index -= 1) {
    const event = currentEvents[index];
    if (event?.type !== "message.received") continue;
    if (isGoalDispatchMarker(event.data.message)) continue;
    const streamIndex = event.meta?.position?.line ?? firstVisibleStreamIndex + index;
    if (pending.afterStreamIndex !== undefined && streamIndex < pending.afterStreamIndex) continue;
    if (pending.turnId !== undefined && event.data.turnId !== pending.turnId
      && (hydration.session.sessionId === undefined || event.data.turnId !== `${hydration.session.sessionId}/${pending.turnId}`)) continue;
    if (messageReceivedMatchesPending(event, pending)) return event.data.turnId;
    // A safety copy from an older version has no cursor. It belongs to the
    // newest accepted send, so an unlike newer user message proves it stale.
    if (pending.afterStreamIndex === undefined) return undefined;
  }
  return undefined;
}

/** A received owner's terminal boundary can outlive the stream window containing its receipt. */
export function pendingTurnCompleted(
  hydration: Pick<ChatHydration, "events" | "priorCount" | "session">,
  pending: PendingChatMessage
): boolean {
  if (pending.turnId === undefined || pending.unconfirmed === true) return false;
  if (pending.sourceSessionId !== undefined && hydration.session.sessionId !== pending.sourceSessionId) return false;
  const priorCount = Math.min(hydration.priorCount ?? 0, hydration.events.length);
  const currentEvents = hydration.events.slice(priorCount);
  const firstVisibleStreamIndex = hydration.session.streamIndex - currentEvents.length;
  const deliveryId = pending.eveDeliveryId ?? (pending.deliveryIdSent === true ? pending.deliveryId : undefined);
  let completed = false;
  for (let index = 0; index < currentEvents.length; index += 1) {
    const event = currentEvents[index];
    if (event === undefined) continue;
    const streamIndex = event.meta?.position?.line ?? firstVisibleStreamIndex + index;
    if (pending.afterStreamIndex !== undefined && streamIndex < pending.afterStreamIndex) continue;
    const ownsDelivery = deliveryId !== undefined && event.meta?.deliveryIds?.includes(deliveryId) === true;
    if ((event.type === "turn.completed" || event.type === "turn.failed") && event.data.turnId === pending.turnId
      && (pending.sourceSessionId !== undefined || ownsDelivery)) completed = true;
    if ((event.type === "session.waiting" || event.type === "session.failed" || event.type === "session.completed")
      && (completed || ownsDelivery)) return true;
  }
  return false;
}

/** Where a remounted chat must keep reading until this pending send reaches a session boundary. */
export function pendingTurnFollowStreamIndex(
  hydration: Pick<ChatHydration, "events" | "priorCount" | "session">,
  pending: PendingChatMessage
): number | undefined {
  if (
    pending.sourceSessionId !== undefined
    && hydration.session.sessionId !== pending.sourceSessionId
  ) return undefined;
  if (pending.settled === true || hydration.session.closed === true) return undefined;
  if (pending.afterStreamIndex === undefined) return undefined;
  const priorCount = Math.min(hydration.priorCount ?? 0, hydration.events.length);
  const currentEvents = hydration.events.slice(priorCount);
  const firstVisibleStreamIndex = hydration.session.streamIndex - currentEvents.length;
  const matchingTurnId = pendingMessageReceivedTurnId(hydration, pending);
  let receiptVisible = false;
  for (let index = 0; index < currentEvents.length; index += 1) {
    const event = currentEvents[index];
    const streamIndex = event?.meta?.position?.line ?? firstVisibleStreamIndex + index;
    if (streamIndex < pending.afterStreamIndex) continue;
    // A dead session cannot produce the missing receipt, even when the queue
    // accepted the send before the runtime failed.
    if (event?.type === "session.failed" || event?.type === "session.completed") return undefined;
    // A later turn has already accepted work after this identified send. Do
    // not rewind its live cursor to rediscover an older receipt and stop at
    // the older turn's waiting boundary.
    if (event?.type === "turn.started" && pending.turnId !== undefined && event.data.turnId !== pending.turnId) {
      return undefined;
    }
    if (
      event?.type === "message.received"
      && event.data.turnId === matchingTurnId
    ) receiptVisible = true;
    if (receiptVisible && event?.type === "session.waiting") return undefined;
  }
  return !receiptVisible
    ? Math.min(hydration.session.streamIndex, pending.afterStreamIndex)
    : hydration.session.streamIndex;
}

/** Draws the locally held message through the normal transcript component. */
export function pendingMessageForTranscript(
  pending: PendingChatMessage,
  options: { imagePreviews?: ReadonlyMap<number, string> } = {}
): EveMessage {
  const pendingId = pending.deliveryId
    ?? pending.turnId
    ?? (pending.afterStreamIndex === undefined ? "pending" : `pending-${pending.afterStreamIndex}`);
  const text = isGoalDispatchMarker(pending.text) ? "" : pending.text;
  const turnId = pending.turnId ?? pendingId;
  const deliveryId = expectedPendingDeliveryId(pending);
  const parts: EveMessagePart[] = [
    ...(text.length === 0
      ? []
      : [{ type: "text" as const, state: "done" as const, stepIndex: 0, text }]),
    ...pendingAttachmentSignatures(pending).map((attachment, index) => {
      const imagePreviewUrl = attachment.mediaType.startsWith("image/") && attachment.attachmentId === undefined
        ? options.imagePreviews?.get(index)
        : undefined;
      const pendingAttachmentUrl = pending.attachments[index]?.url;
      return {
        type: "file" as const,
        mediaType: attachment.mediaType,
        ...(attachment.attachmentId !== undefined && attachment.attachmentId.startsWith("att_")
          ? { url: `/api/chats/files/${encodeURIComponent(attachment.attachmentId)}/download` }
          : imagePreviewUrl !== undefined
            ? { url: imagePreviewUrl }
            // Object URLs are browser memory: a record that outlived its
            // send (refusal restore, persistence, reload) cannot keep one.
            : pendingAttachmentUrl === undefined || pendingAttachmentUrl.startsWith("blob:")
              ? {}
              : { url: pendingAttachmentUrl }),
        ...(attachment.filename === undefined ? {} : { filename: attachment.filename })
      };
    })
  ];
  return {
    id: `${pendingId}:pending-user`,
    role: "user",
    metadata: { optimistic: true, status: "submitted", turnId,
      ...(pending.steer === true ? { steer: true } : {}),
      ...(deliveryId === undefined ? {} : { deliveryIds: [deliveryId] }) },
    parts
  };
}

function expectedPendingDeliveryId(pending: PendingChatMessage): string | undefined {
  return pending.eveDeliveryId ?? (pending.deliveryIdSent === true ? pending.deliveryId : undefined);
}

function messageOwnsPendingDelivery(message: EveMessage, pending: PendingChatMessage): boolean {
  const expectedId = expectedPendingDeliveryId(pending);
  if (expectedId === undefined) return true;
  const ids = messageDeliveryIds(message);
  if (ids.length > 0) return ids.includes(expectedId);
  if (message.metadata?.optimistic === true) return message.id === `${pending.deliveryId}:pending-user`;
  return pending.turnId !== undefined && message.metadata?.turnId === pending.turnId;
}

/** Whether a durable user row carries the pending send's exact visible content. */
export function pendingMessageMatches(
  message: EveMessage,
  pending: PendingChatMessage,
  options: { allowMissingDigest?: boolean } = {}
): boolean {
  if (message.role !== "user") return false;
  if (!messageOwnsPendingDelivery(message, pending)) return false;
  if (isGoalDispatchMarker(pending.text)) return false;
  if (pending.unconfirmed === true && pending.turnId === undefined
    && !messageDeliveryIds(message).includes(expectedPendingDeliveryId(pending) ?? "")) return false;
  const receivedText = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
  if (pending.text.trim().length > 0
    && !receiptContainsPendingText(withoutFileAttachmentMarkers(userMessageWithoutAttachedImageMarkers(receivedText)), pending)) return false;
  const files = message.parts.filter((part) => part.type === "file");
  const signatures = pendingAttachmentSignatures(pending);
  const expectedFiles = signatures.filter((attachment) => !attachment.mediaType.startsWith("image/")
    && attachment.mediaType !== "application/pdf" && attachment.attachmentId === undefined);
  const expectedImages = signatures.filter((attachment) => attachment.attachmentId === undefined && attachment.mediaType.startsWith("image/"));
  const expectedPdfs = signatures.filter((attachment) => attachment.mediaType === "application/pdf" && attachment.attachmentId === undefined);
  if (
    files.length !== expectedFiles.length
    || !files.every((part, index) => {
      const attachment = expectedFiles[index];
      const digest = (part as EveMessagePart & { digest?: unknown }).digest;
      return attachment !== undefined
        && part.mediaType === attachment.mediaType
        && part.filename === attachment.filename
        && (
          attachment.digest === undefined
          || digest === attachment.digest
          || (options.allowMissingDigest === true && digest === undefined)
        );
    })
  ) return false;
  const expectedGeneralFiles = signatures.filter((attachment) => attachment.attachmentId !== undefined);
  const receivedGeneralFiles = parseGeneralAttachmentIds(receivedText);
  if (expectedGeneralFiles.length !== receivedGeneralFiles.length
    || !expectedGeneralFiles.every((attachment) => receivedGeneralFiles.includes(attachment.attachmentId!))) return false;
  const pdfs = attachedFilesInMessage(receivedText);
  if (!pdfMarkersMatchPending(expectedPdfs, pdfs)) return false;
  const images = attachedImagesInMessage(receivedText);
  return imageMarkersMatchPending(expectedImages, images);
}

function pdfMarkersMatchPending(
  expected: readonly PendingChatAttachmentSignature[],
  observed: ReturnType<typeof attachedFilesInMessage>
): boolean {
  const used = new Set<number>();
  return expected.every((attachment) => {
    const index = observed.findIndex((file, candidate) => !used.has(candidate)
      && file.filename === attachment.filename
      && (attachment.digest === undefined || file.id.startsWith(`upload-file:${attachment.digest}:`)));
    if (index < 0) return false;
    used.add(index);
    return true;
  });
}

function imageMarkersMatchPending(
  expected: readonly PendingChatAttachmentSignature[],
  observed: ReturnType<typeof attachedImagesInMessage>
): boolean {
  const used = new Set<number>();
  return expected.every((attachment) => {
    const index = observed.findIndex((image, candidate) => !used.has(candidate)
      && image.mediaType === attachment.mediaType
      && image.filename === attachment.filename
      && (attachment.digest === undefined || image.id === `upload:${attachment.digest}`));
    if (index < 0) return false;
    used.add(index);
    return true;
  });
}

/** Whether a projected user row contains this complete text delivery. */
export function messageContainsPendingText(
  message: EveMessage,
  pending: PendingChatMessage
): boolean {
  if (message.role !== "user") return false;
  if (!messageOwnsPendingDelivery(message, pending)) return false;
  const received = messageText(message);
  if (pending.unconfirmed === true && pending.turnId === undefined
    && !messageDeliveryIds(message).includes(expectedPendingDeliveryId(pending) ?? "")) {
    return message.metadata?.optimistic === true
      && (received.trim() === pending.text.trim() || received === optimisticAttachmentSummary(pending));
  }
  if (receiptContainsPendingText(received, pending)) return true;
  // Eve folds every input committed to one turn into a single user row whose
  // text parts join without a separator, so a same-turn steer can only be
  // found by comparing against each part on its own.
  if (message.parts.some(
    (part) => part.type === "text" && pending.unconfirmed !== true
      && foldedReceiptContains(part.text, pending.text)
  )) return true;
  // Eve's local optimistic projection has only one text part. It joins the
  // message text and attachment stubs with one newline, then replaces that row
  // with structured parts once `message.received` arrives. Recognize this
  // projection only while it is explicitly marked optimistic: durable rows
  // still need the filename, MIME type and digest checks in pendingMessageMatches.
  return message.metadata?.optimistic === true && received === optimisticAttachmentSummary(pending);
}

/**
 * Whether a user row folded this send into its own turn. A send can only join a
 * row's still-open turn, and folded receipts are cumulative, so a genuine fold
 * leaves the row holding at least one input besides the pending text. A durable
 * row equal to the send alone is an older message that merely repeats it — the
 * pending copy still belongs to a later send. An optimistic row is the send's
 * own projection, so an exact match counts there.
 */
export function messageFoldsPending(
  message: EveMessage,
  pending: PendingChatMessage
): boolean {
  if (message.role !== "user") return false;
  if (!messageOwnsPendingDelivery(message, pending)) return false;
  const received = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  if (received === pending.text) return message.metadata?.optimistic === true;
  if (pending.unconfirmed === true && pending.turnId === undefined) return false;
  if (!foldedReceiptContains(received, pending.text)) return false;
  return pending.attachments.length === 0 && (pending.attachmentSignatures?.length ?? 0) === 0
    ? true
    : pendingMessageMatches(message, pending, { allowMissingDigest: true });
}

function optimisticAttachmentSummary(pending: PendingChatMessage): string {
  return [
    pending.text.trim(),
    ...pendingAttachmentSignatures(pending).map((attachment) =>
      attachment.filename === undefined ? "[file]" : `[file: ${attachment.filename}]`
    )
  ].filter((part) => part.length > 0).join("\n");
}

const BASE64_DATA_URL = /^data:[^;,]*;base64,([A-Za-z0-9+/]*={0,2})$/;

function decodeDataUrlBytes(url: string): Uint8Array | null {
  const match = BASE64_DATA_URL.exec(url);
  if (match === null || match[1] === undefined) return null;
  return Uint8Array.from(atob(match[1]), (character) => character.charCodeAt(0));
}

/** Builds URL-free identities that distinguish files with the same display metadata. */
export async function identifyPendingChatAttachments(
  attachments: readonly ComposerAttachment[]
): Promise<readonly PendingChatAttachmentSignature[]> {
  return Promise.all(attachments.map(async ({ filename, mediaType, url, file, imageUpload, storedGeneralFile, storedDriveFile }) => {
    if (storedDriveFile !== undefined) {
      return {
        attachmentId: storedDriveFile.id,
        digest: driveFileAttachmentDigest(storedDriveFile),
        ...(filename === undefined ? {} : { filename }),
        mediaType
      };
    }
    if (storedGeneralFile !== undefined) {
      return {
        attachmentId: storedGeneralFile.id,
        digest: storedGeneralFile.sha256,
        ...(filename === undefined ? {} : { filename }),
        mediaType
      };
    }
    if (file !== undefined && file.size > 25 * 1024 * 1024) {
      return { ...(filename === undefined ? {} : { filename }), mediaType };
    }
    // A compose-time upload carries its stored digest once ready; before
    // that its identity is deferred to the signatures the settled upload
    // produces, since hashing its local preview would never match the
    // durable marker. Other images identify by their url digest, the same
    // value the upload reference embeds. Every other attachment identifies
    // by content: the File's bytes when present, or the bytes a stored
    // `data:` url decodes back to, so a queue-restored send and a
    // re-attached file hash the same.
    if (imageUpload !== undefined) {
      return {
        ...(imageUpload.digest === undefined ? {} : { digest: imageUpload.digest }),
        ...(filename === undefined ? {} : { filename }),
        mediaType
      };
    }
    const dataUrlBytes = file !== undefined ? null : decodeDataUrlBytes(url);
    return {
      digest: mediaType.startsWith("image/")
        ? await sha256(url)
        : file !== undefined
          ? await sha256Bytes(new Uint8Array(await file.arrayBuffer()))
          : dataUrlBytes !== null
            ? await sha256Bytes(dataUrlBytes)
            : await sha256(url),
      ...(filename === undefined ? {} : { filename }),
      mediaType
    };
  }));
}

function parseStoredPendingChatMessage(stored: string): PendingChatMessage | null {
  try {
    return parsePendingChatMessage(JSON.parse(stored));
  } catch {
    return null;
  }
}

function parsePendingDraftAttempt(stored: string): PendingDraftAttempt | null {
  try {
    const candidate: unknown = JSON.parse(stored);
    if (typeof candidate !== "object" || candidate === null) return null;
    const attempt = candidate as Partial<PendingDraftAttempt>;
    if (
      typeof attempt.afterStreamIndex !== "number"
      || !Number.isSafeInteger(attempt.afterStreamIndex)
      || attempt.afterStreamIndex < 0
      || typeof attempt.deliveryId !== "string"
      || typeof attempt.submittedText !== "string"
      || typeof attempt.text !== "string"
    ) return null;
    return {
      afterStreamIndex: attempt.afterStreamIndex,
      deliveryId: attempt.deliveryId,
      submittedText: attempt.submittedText,
      text: attempt.text
    };
  } catch {
    return null;
  }
}

/** Validates and normalizes pending-message data read from browser storage. */
export function parsePendingChatMessage(value: unknown): PendingChatMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as {
    settled?: unknown;
    unconfirmed?: unknown;
    afterStreamIndex?: unknown;
    deliveryId?: unknown;
    agentInvocation?: unknown;
    steer?: unknown;
    deliveryIdSent?: unknown;
    eveDeliveryId?: unknown;
    attachments?: unknown;
    attachmentSignatures?: unknown;
    images?: unknown;
    imageSignatures?: unknown;
    previousUserMessageId?: unknown;
    sentAfterMessageId?: unknown;
    sentAfterStoredMessageId?: unknown;
    goalBootstrapUntil?: unknown;
    sourceSessionId?: unknown;
    submittedText?: unknown;
    text?: unknown;
    turnId?: unknown;
  };
  const storedAttachments = candidate.attachments ?? candidate.images;
  if (typeof candidate.text !== "string" || !Array.isArray(storedAttachments)) return null;
  if (candidate.unconfirmed !== undefined && typeof candidate.unconfirmed !== "boolean") return null;
  if (isGoalDispatchMarker(candidate.text)) return null;
  const afterStreamIndex = candidate.afterStreamIndex;
  if (
    afterStreamIndex !== undefined
    && (typeof afterStreamIndex !== "number" || !Number.isSafeInteger(afterStreamIndex) || afterStreamIndex < 0)
  ) return null;
  const deliveryId = candidate.deliveryId;
  if (deliveryId !== undefined && typeof deliveryId !== "string") return null;
  if (candidate.deliveryIdSent !== undefined && candidate.deliveryIdSent !== true) return null;
  if (candidate.deliveryIdSent === true && (typeof deliveryId !== "string" || deliveryId.length === 0)) return null;
  if (candidate.agentInvocation !== undefined && candidate.agentInvocation !== true) return null;
  if (candidate.steer !== undefined && candidate.steer !== true) return null;
  if (candidate.agentInvocation === true && (!deliveryId || candidate.deliveryIdSent === true || candidate.eveDeliveryId !== undefined)) return null;
  const eveDeliveryId = candidate.eveDeliveryId;
  if (eveDeliveryId !== undefined && (typeof eveDeliveryId !== "string" || eveDeliveryId.length === 0)) return null;
  const previousUserMessageId = candidate.previousUserMessageId;
  if (
    previousUserMessageId !== undefined
    && previousUserMessageId !== null
    && typeof previousUserMessageId !== "string"
  ) return null;
  const sentAfterStoredMessageId = candidate.sentAfterStoredMessageId;
  const sentAfterMessageId = candidate.sentAfterMessageId;
  if (sentAfterMessageId !== undefined && sentAfterMessageId !== null && typeof sentAfterMessageId !== "string") return null;
  if (
    sentAfterStoredMessageId !== undefined
    && sentAfterStoredMessageId !== null
    && typeof sentAfterStoredMessageId !== "string"
  ) return null;
  const turnId = candidate.turnId;
  if (turnId !== undefined && typeof turnId !== "string") return null;
  const goalBootstrapUntil = candidate.goalBootstrapUntil;
  if (goalBootstrapUntil !== undefined && (typeof goalBootstrapUntil !== "number" || !Number.isSafeInteger(goalBootstrapUntil) || goalBootstrapUntil <= 0)) return null;
  const sourceSessionId = candidate.sourceSessionId;
  if (sourceSessionId !== undefined && typeof sourceSessionId !== "string") return null;
  const submittedText = candidate.submittedText;
  if (submittedText !== undefined && typeof submittedText !== "string") return null;
  const attachments = storedAttachments.filter(isComposerAttachment);
  if (attachments.length !== storedAttachments.length) return null;
  const attachmentSignatures = candidate.attachmentSignatures ?? candidate.imageSignatures;
  if (attachmentSignatures !== undefined && !Array.isArray(attachmentSignatures)) return null;
  const parsedAttachmentSignatures = attachmentSignatures?.filter(isPendingChatAttachmentSignature);
  if (parsedAttachmentSignatures !== undefined && parsedAttachmentSignatures.length !== attachmentSignatures?.length) return null;
  return {
    ...(candidate.settled === true ? { settled: true } : {}),
    ...(candidate.unconfirmed === true ? { unconfirmed: true } : {}),
    ...(afterStreamIndex === undefined ? {} : { afterStreamIndex }),
    ...(deliveryId === undefined ? {} : { deliveryId }),
    ...(candidate.deliveryIdSent === true ? { deliveryIdSent: true as const } : {}),
    ...(candidate.agentInvocation === true ? { agentInvocation: true as const } : {}),
    ...(candidate.steer === true ? { steer: true as const } : {}),
    ...(eveDeliveryId === undefined ? {} : { eveDeliveryId }),
    attachments,
    ...(parsedAttachmentSignatures === undefined ? {} : { attachmentSignatures: parsedAttachmentSignatures }),
    ...(previousUserMessageId === undefined ? {} : { previousUserMessageId }),
    ...(sentAfterMessageId === undefined ? {} : { sentAfterMessageId }),
    ...(sentAfterStoredMessageId === undefined ? {} : { sentAfterStoredMessageId }),
    ...(goalBootstrapUntil === undefined ? {} : { goalBootstrapUntil }),
    ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
    ...(submittedText === undefined ? {} : { submittedText }),
    text: candidate.text,
    ...(turnId === undefined ? {} : { turnId })
  };
}

/**
 * Whether a pending copy waits for the chat's first history page. Only a copy
 * read back from storage waits, and only when history already confirmed it or
 * it follows stored messages: drawn earlier it paints alone and then moves.
 * A message sent from this page shows as soon as it leaves, and so does a
 * restored first message, which has no history to wait for.
 */
export function pendingAwaitsHistory(
  pending: PendingChatMessage,
  restored: readonly PendingChatMessage[],
  historyUnread: boolean
): boolean {
  return historyUnread
    && restored.some((candidate) => samePendingChatMessage(candidate, pending))
    && (pending.settled === true || pending.previousUserMessageId != null || pending.sentAfterStoredMessageId != null);
}

/** Whether two recovery records describe the same browser submission. */
export function samePendingChatMessage(left: PendingChatMessage, right: PendingChatMessage): boolean {
  if (left === right) return true;
  if (left.deliveryId !== undefined || right.deliveryId !== undefined) {
    return left.deliveryId !== undefined && left.deliveryId === right.deliveryId;
  }
  return left.afterStreamIndex === right.afterStreamIndex
    && left.previousUserMessageId === right.previousUserMessageId
    && left.sentAfterMessageId === right.sentAfterMessageId
    && left.sentAfterStoredMessageId === right.sentAfterStoredMessageId
    && left.sourceSessionId === right.sourceSessionId
    && left.text === right.text
    && JSON.stringify(pendingAttachmentSignatures(left)) === JSON.stringify(pendingAttachmentSignatures(right));
}

export function pendingAttachmentSignatures(pending: PendingChatMessage): readonly PendingChatAttachmentSignature[] {
  return pending.attachmentSignatures ?? pending.attachments.map(({ filename, mediaType }) => ({
    ...(filename === undefined ? {} : { filename }),
    mediaType
  }));
}

/**
 * Whether a send's attachments are the same files a pending message carried:
 * a send is that message again only when it carries the same files. Stored
 * signatures keep a content digest for exactly this check, so a different
 * file re-attached under the same name cannot pass as the earlier message. A
 * signature too old to carry a digest still matches on filename and media
 * type alone, the most such a record can prove.
 */
export function attachmentSignaturesMatch(
  candidate: readonly PendingChatAttachmentSignature[],
  expected: readonly PendingChatAttachmentSignature[]
): boolean {
  if (candidate.length !== expected.length) return false;
  const remaining = [...expected];
  return candidate.every((attachment) => {
    const index = remaining.findIndex((signature) =>
      signature.mediaType === attachment.mediaType
      && signature.filename === attachment.filename
      && (signature.digest === undefined || signature.digest === attachment.digest));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

/**
 * The signatures an uncertain resend must match. Records written before
 * content digests hashed the stored `data:` url instead of the file's bytes,
 * so a digest alone can refuse a genuine retry: the record's attachments
 * keep that url, and decoding it recovers the digest a re-attached file
 * actually produces.
 */
export async function resendAttachmentSignatures(
  pending: PendingChatMessage
): Promise<readonly PendingChatAttachmentSignature[]> {
  const signatures = pendingAttachmentSignatures(pending);
  const decoded = await identifyPendingChatAttachments(pending.attachments);
  return signatures.map((signature, index) =>
    pending.attachments[index]?.url.startsWith("data:") === true && decoded[index] !== undefined
      ? { ...signature, digest: decoded[index].digest }
      : signature);
}

export function messageReceivedMatchesPending(
  event: Extract<MessageStreamEvent, { type: "message.received" }>,
  pending: PendingChatMessage,
  options: { requireExactAttachmentUrls?: boolean } = {}
): boolean {
  if (isRuntimeAuthoredMessage(event.data) || isGoalDispatchMarker(event.data.message)) return false;
  const expectedDeliveryId = pending.eveDeliveryId
    ?? (pending.deliveryIdSent === true ? pending.deliveryId : undefined);
  if (expectedDeliveryId !== undefined) {
    if (event.meta?.deliveryIds?.includes(expectedDeliveryId) !== true) return false;
  } else if (pending.unconfirmed === true && pending.turnId === undefined) {
    return false;
  }
  const receivedText = event.data.parts?.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n") ?? event.data.message;
  const receivedImages = attachedImagesInMessage(receivedText);
  const expectedFiles = pendingAttachmentSignatures(pending)
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => attachment.mediaType !== "application/pdf" && attachment.attachmentId === undefined
      && (receivedImages.length === 0 || !attachment.mediaType.startsWith("image/")));
  const receivedFiles = event.data.parts?.filter((part) => part.type === "file") ?? [];
  if (
    receivedFiles.length !== expectedFiles.length
    || !receivedFiles.every((file, index) => {
      const expected = expectedFiles[index];
      const expectedUrl = pending.attachments[expected?.index ?? -1]?.url;
      return expected !== undefined
        && file.mediaType === expected.attachment.mediaType
        && file.filename === expected.attachment.filename
        && (
          options.requireExactAttachmentUrls !== true
          || (expectedUrl !== undefined && file.url === expectedUrl)
        );
    })
  ) return false;
  const expectedGeneralFiles = pendingAttachmentSignatures(pending).filter((attachment) => attachment.attachmentId !== undefined);
  const receivedGeneralFiles = parseGeneralAttachmentIds(receivedText);
  if (expectedGeneralFiles.length !== receivedGeneralFiles.length
    || !expectedGeneralFiles.every((attachment) => receivedGeneralFiles.includes(attachment.attachmentId!))) return false;
  const expectedImages = pendingAttachmentSignatures(pending).filter((attachment) => attachment.attachmentId === undefined && attachment.mediaType.startsWith("image/"));
  if (receivedImages.length > 0 && !imageMarkersMatchPending(expectedImages, receivedImages)) return false;
  const expectedPdfs = pendingAttachmentSignatures(pending).filter((attachment) => attachment.mediaType === "application/pdf" && attachment.attachmentId === undefined);
  const pdfs = attachedFilesInMessage(receivedText);
  if (!pdfMarkersMatchPending(expectedPdfs, pdfs)) return false;
  if (pending.text.length === 0) return true;
  const receivedTexts = event.data.parts
    ?.flatMap((part) => part.type === "text" ? [part.text] : []);
  const visible = withoutFileAttachmentMarkers(userMessageWithoutAttachedImageMarkers(receivedTexts?.join("\n") ?? event.data.message));
  // A folded receipt keeps one part per input, so a send with its own newlines
  // still matches its part exactly before the flattened checks apply.
  if (receivedTexts?.some((text) => text.trim() === pending.text.trim()) === true) return true;
  if (pending.unconfirmed === true && pending.turnId === undefined) {
    return foldedReceiptContains(withoutAttachedFileMarkers(visible), pending.text);
  }
  return receiptContainsPendingText(visible, pending);
}

function receiptContainsPendingText(received: string, pending: PendingChatMessage): boolean {
  const visible = withoutAttachedFileMarkers(withoutFileAttachmentMarkers(received));
  return foldedReceiptContains(visible, pending.text);
}

function foldedReceiptContains(receivedText: string, pendingText: string): boolean {
  const received = receivedText.trim();
  const pending = pendingText.trim();
  if (received === pending) return true;
  // Eve joins the inputs folded into one turn with a single newline; older
  // queued folds used two. A pending text with its own newlines is
  // indistinguishable from several sends sharing the fold, so it can only
  // prove itself on two-newline boundaries and otherwise stays recoverable.
  const boundary = pending.includes("\n") ? "\n\n" : "\n";
  return received.startsWith(`${pending}${boundary}`)
    || received.endsWith(`${boundary}${pending}`)
    || received.includes(`${boundary}${pending}${boundary}`);
}

function isComposerAttachment(value: unknown): value is ComposerAttachment {
  if (typeof value !== "object" || value === null) return false;
  const attachment = value as { filename?: unknown; mediaType?: unknown; url?: unknown };
  return (
    typeof attachment.mediaType === "string"
    && typeof attachment.url === "string"
    && (attachment.filename === undefined || typeof attachment.filename === "string")
  );
}

function isPendingChatAttachmentSignature(value: unknown): value is PendingChatAttachmentSignature {
  if (typeof value !== "object" || value === null) return false;
  const attachment = value as { digest?: unknown; attachmentId?: unknown; filename?: unknown; mediaType?: unknown };
  return (
    typeof attachment.mediaType === "string"
    && (attachment.digest === undefined || typeof attachment.digest === "string")
    && (attachment.attachmentId === undefined || (typeof attachment.attachmentId === "string" && /^(att|drive)_[0-9a-f-]{36}$/i.test(attachment.attachmentId)))
    && (attachment.filename === undefined || typeof attachment.filename === "string")
  );
}

function parseGeneralAttachmentIds(message: string): string[] {
  try {
    return [
      ...parseAttachmentReferences(message).references.map(({ id }) => id),
      ...parseDriveFileReferences(message).files.map(({ id }) => id)
    ];
  } catch { return []; }
}

export function driveFileAttachmentDigest(file: NonNullable<ComposerAttachment["storedDriveFile"]>): string {
  return `drive:${file.id}:${file.driveId}:${file.name}:${file.bytes}`;
}

function withoutFileAttachmentMarkers(message: string): string {
  try { message = parseAttachmentReferences(message).message; } catch { /* malformed markers stay visible */ }
  try { return parseDriveFileReferences(message).message; } catch { return message; }
}

async function sha256(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Bytes(value: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", Uint8Array.from(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
