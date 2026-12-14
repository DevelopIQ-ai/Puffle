import { trackActivityTiming } from "./activity-timing";
import { Client, ClientError, SessionNotActiveError, conversationOf, type ConversationState } from "eve/client";
import { createLegacyTranscript } from "./legacy-transcript";
import { NativeChatHistory } from "./native-chat-history";
import { questionBatchOpening } from "./question-batch";
import { nativeChatEvents } from "./native-chat-events";
import { nativeTranscriptMessages } from "./native-transcript";
import { readNdjsonStream } from "../../node_modules/eve/dist/src/client/ndjson.js";
import { createEventReader } from "../../node_modules/eve/dist/src/protocol/session-lines.js";
import { activeTurn, activity, idle } from "eve/events";
import { browserActivityEvent } from "./browser-activity-event";
import { consoleReplay, replayHeaders } from "./session-replay";
import { browserTimeZoneHeaders } from "./browser-timezone";
import { resolveSessionToken, SessionExpiredError } from "./session-auth";
import { fetchSessionStream } from "./session-stream";
import { recoverChatRead } from "./chat-read-recovery";
import { chatErrorDetails } from "./chat-diagnostics";
import type { SessionToken } from "./session-auth";
export type { SessionToken, SessionTokenOptions } from "./session-auth";
import type { ClientSessionState, ReconnectOptions as StreamReconnectPolicy } from "eve/client";
import type { TranscriptCancelResult as CancelSessionResult, TranscriptReducerEvent, TranscriptEvent as MessageStreamEvent } from "./transcript-events";
import type { TranscriptMessage as EveMessage, TranscriptMessageData as EveMessageData, TranscriptPart as EveMessagePart } from "./transcript-message";
import type { MessageContent, SessionStreamEvent } from "eve/client";
import type { ChatRun, ConversationStatus } from "./console-api";
import { chatTurnAwaitingInput } from "./console-api";
import { recordTranscriptMetric } from "./transcript-performance";
import { traceEnvironment, traceStreamRead, tracedFetch, type StreamReadTrace } from "./replay-trace";
import { dispatchChatTrace } from "./chat-trace-events";
import { isGoalDispatchMarker } from "../../../agent/lib/goal-dispatch-marker.ts";
import { isRuntimeAuthoredMessage } from "../../../agent/lib/message-provenance.ts";
import { advanceTurnWait, NO_TURN_WAIT, type TurnWait } from "../../../agent/lib/turn-waits.ts";
import { parseAutomationDefinitionResult } from "../../../agent/lib/automation-message.ts";
import { turnSequenceOf } from "../../../agent/lib/turn-stop.ts";
import { mergeWebSearchSources, webSearchSources, type WebSearchSource } from "../../../agent/lib/web-search-sources";
import { attachedImagesInMessage, attachmentMessage, userMessageWithoutAttachedImageMarkers, type StoredChatImageAttachment } from "./chat-image-attachments";
import { storedChatFileMarker } from "./chat-file-attachments";
import { attachmentReferencesMarker, driveFileReferencesMarker } from "../../../agent/lib/file-upload-contract.ts";
import { parseAttachmentReferences } from "../../../agent/lib/file-upload-contract.ts";
import type { DriveFileAttachmentReference } from "../../../agent/lib/file-upload-contract.ts";
import type { StoredChatFile } from "../../../agent/lib/chat-files.ts";
import type { StoredGeneralFile } from "./general-file-upload";

/** One attachment the composer is sending, already read as a `data:` url. */
export interface ComposerAttachment {
  readonly filename?: string;
  readonly mediaType: string;
  readonly url: string;
  readonly file?: File;
  /**
   * A composition-time upload the send reuses instead of posting the bytes
   * again. Browser memory only: serializers drop it, so queue and draft
   * persistence see the same attachment shape as before.
   */
  readonly imageUpload?: ComposerImageUpload;
  /** Compose-time work; queue storage retains only its settled attachment. */
  readonly generalFileUpload?: { readonly promise: Promise<{ readonly attachment: ComposerAttachment; readonly stored: ChatFileReference }> };
  /** Verified against original bytes and authenticated metadata before reuse. */
  readonly storedGeneralFile?: StoredGeneralFile;
  /** A large file already stored in the sender's own Drive. */
  readonly storedDriveFile?: DriveFileReference;
}

export interface ComposerImageUpload {
  /**
   * The stored image once it is ready: settles with the upload this
   * attachment's send should reference, never with a second request's.
   */
  readonly promise: Promise<ComposerImageUploadResult>;
  /** The content digest of a ready upload, `stored.id` without `upload:`. */
  readonly digest?: string;
  /** Local preview the outgoing row may show until the durable image loads. */
  readonly previewUrl: string;
}

export interface ComposerImageUploadResult {
  readonly attachment: ComposerAttachment;
  readonly stored: StoredChatImageAttachment;
}

export interface GeneralFileReference {
  readonly id: `att_${string}`;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
}

export type DriveFileReference = DriveFileAttachmentReference;
export type ChatFileReference = GeneralFileReference | DriveFileReference;

/** Opaque server receipt identities, never inferred from visible text. */
export function messageDeliveryIds(message: EveMessage): readonly string[] {
  const ids = (message.metadata as { deliveryIds?: unknown } | undefined)?.deliveryIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

export function withMessageDeliveryIds(message: EveMessage, deliveryIds: readonly string[]): EveMessage {
  const metadata = { ...message.metadata, deliveryIds };
  return { ...message, metadata };
}

let syntheticEventSequence = 0;

/** Eve leaves the turn id empty on work resumed by an answered input request. */
export function projectionTurnId(turnId: string, sequence: number): string {
  return turnId === "" && Number.isSafeInteger(sequence) && sequence >= 0
    ? `unnamed-turn:${sequence}`
    : turnId;
}

function messageProjectionEvent(event: TranscriptReducerEvent): TranscriptReducerEvent {
  const data = (event as { readonly data?: { readonly turnId?: unknown; readonly sequence?: unknown } }).data;
  if (data?.turnId !== "" || typeof data.sequence !== "number") return event;
  const turnId = projectionTurnId(data.turnId, data.sequence);
  return turnId === "" ? event : {
    ...event,
    data: { ...data, turnId }
  } as TranscriptReducerEvent;
}

/** The server stamps `meta` on every persisted event; event literals in tests
 * and older stored rows may lack it, and eve's reducer requires the object. */
function withEventMeta(event: TranscriptReducerEvent): TranscriptReducerEvent {
  const meta = "meta" in event ? event.meta : undefined;
  if (meta?.id !== undefined) return event;
  const data = (event as { data?: { sequence?: number; turnId?: string } }).data;
  const id = typeof data?.sequence === "number" && typeof data.turnId === "string"
    ? `${data.turnId}:${data.sequence}`
    : typeof data?.turnId === "string"
      ? data.turnId
      : `event-${syntheticEventSequence++}`;
  return { ...event, meta: { ...meta, at: meta?.at ?? new Date(0).toISOString(), id } } as TranscriptReducerEvent;
}

/**
 * A step that intentionally delivered nothing completes its message as `null`.
 * Eve 0.82 stores that `null` as the text part's text, which breaks every
 * reader of text parts, so drop the step's text part as eve 0.67 did.
 */
function withoutEmptyDeliveryText(event: TranscriptReducerEvent, data: EveMessageData): EveMessageData {
  if (event.type !== "message.completed" || event.data.message !== null) return data;
  const { stepIndex, turnId } = event.data;
  const index = data.messages.findIndex((message) => message.role === "assistant" && message.metadata?.turnId === turnId);
  const message = index < 0 ? undefined : data.messages[index]!;
  const empty = (part: EveMessage["parts"][number]) => part.type === "text" && part.stepIndex === stepIndex && typeof part.text !== "string";
  if (message === undefined || !message.parts.some(empty)) return data;
  const messages = [...data.messages];
  messages[index] = { ...message, parts: message.parts.filter((part) => !empty(part)) };
  return { ...data, messages };
}

/**
 * A call the turn never answered stays in its transcript as a neutral row.
 * Since eve 0.74 the reducer drops such a part when its turn ends and tracks
 * the call as interrupted in its conversation state instead; the transcript
 * renders parts, so put back exactly the unanswered parts it removed.
 */
function keepUnfinishedToolParts(before: EveMessageData, after: EveMessageData, turnId: string): EveMessageData {
  const index = after.messages.findIndex((message) => message.role === "assistant" && message.metadata?.turnId === turnId);
  const prior = before.messages.find((message) => message.role === "assistant" && message.metadata?.turnId === turnId);
  if (index < 0 || prior === undefined) return after;
  const settled = after.messages[index]!;
  const kept = new Set(settled.parts.flatMap((part) => part.type === "dynamic-tool" ? [part.toolCallId] : []));
  const dropped = (part: EveMessage["parts"][number]) =>
    part.type === "dynamic-tool" && part.state === "input-available" && !kept.has(part.toolCallId);
  if (!prior.parts.some(dropped)) return after;
  const parts: EveMessage["parts"][number][] = [];
  let next = 0;
  for (const part of prior.parts) {
    if (dropped(part)) parts.push(part);
    else if (next < settled.parts.length) parts.push(settled.parts[next++]!);
  }
  parts.push(...settled.parts.slice(next));
  const messages = [...after.messages];
  messages[index] = { ...settled, parts };
  return { ...after, messages };
}

/**
 * The message for one turn. Text alone stays a plain string, which is what eve
 * records and what every other channel sends; an attachment makes it the AI SDK's
 * `UserContent`, so eve carries the bytes through to the model instead of a
 * filename the model could only read about.
 *
 * Browser images are durable Puffle attachment markers. Other files remain Eve
 * file parts because the session route accepts text and file parts only.
 */
export function turnMessage(
  text: string,
  attachments: readonly ComposerAttachment[],
  images: readonly StoredChatImageAttachment[] = [],
  files: readonly StoredChatFile[] = [],
  generalFiles: readonly ChatFileReference[] = []
): MessageContent {
  const uploadedFiles = generalFiles.flatMap((file) => "driveId" in file ? [] : [file.id]);
  const driveFiles = generalFiles.flatMap((file) => "driveId" in file ? [file] : []);
  const message = [attachmentMessage(text, images), ...files.map(storedChatFileMarker),
    ...(uploadedFiles.length === 0 ? [] : [attachmentReferencesMarker(uploadedFiles)]),
    ...(driveFiles.length === 0 ? [] : [driveFileReferencesMarker(driveFiles)])]
    .filter((part) => part.length > 0).join("\n\n");
  if (attachments.length === 0) return message;
  return [
    ...(message.length === 0 ? [] : [{ type: "text" as const, text: message }]),
    ...attachments.map((attachment) => ({
      type: "file" as const,
      data: attachment.url,
      mediaType: attachment.mediaType,
      ...(attachment.filename === undefined ? {} : { filename: attachment.filename })
    }))
  ];
}

/**
 * The copy a failed send shows under the composer. `fetch` rejects with a bare
 * `TypeError` when no response arrives (a dropped connection, or an edge that
 * answered before the upload finished), and its message is the engine's own:
 * "Failed to fetch" in chromium, "Load failed" in safari, "NetworkError when
 * attempting to fetch resource." in firefox. Showing it verbatim reads as a
 * console fault rather than the retryable network failure it is.
 */
export function sendFailureMessage(cause: unknown): string {
  if (cause instanceof ClientError && cause.status === 401) return new SessionExpiredError().message;
  if (cause instanceof TypeError && isFetchRejection(cause.message)) {
    return "Puffle couldn't reach the server. Check your connection and try again.";
  }
  return cause instanceof Error ? cause.message : String(cause);
}

function isFetchRejection(message: string): boolean {
  return message === "Failed to fetch"
    || message === "Load failed"
    || message.startsWith("NetworkError when attempting to fetch");
}

/**
 * An image upload refusal with the server's reason attached. The code tells
 * composition-time callers whether a retry can ever help: a network drop or
 * unavailable storage is worth retrying, while a refused attachment, a missing
 * chat, or an unavailable draft fails the same way every time in this scope.
 */
export class ChatImageUploadError extends Error {
  constructor(
    readonly code: string | undefined,
    message: string
  ) {
    super(message);
    this.name = "ChatImageUploadError";
  }
}

/** Refusals no same-scope retry can change. Anything else may be transient. */
export const NON_RETRYABLE_IMAGE_UPLOAD_CODES: ReadonlySet<string> = new Set([
  "invalid_attachments",
  "invalid_chat",
  "draft_unavailable",
  "not_found"
]);

/** Whether one failed image upload is worth trying again in the same scope. */
export function imageUploadRetryable(cause: unknown): boolean {
  return !(cause instanceof ChatImageUploadError
    && cause.code !== undefined
    && NON_RETRYABLE_IMAGE_UPLOAD_CODES.has(cause.code));
}

/**
 * Saves one image's bytes in Puffle before the Eve request can hand them to a
 * sandbox. Unlike the batch, a single failure performs no draft-wide cleanup:
 * background composition uploads share a draft with siblings that are still
 * going, and a refused draft would invalidate them.
 */
export async function storeChatImageAttachment(input: {
  readonly attachment: ComposerAttachment;
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<StoredChatImageAttachment> {
  const images = await storeChatImagesRequest({
    attachments: [input.attachment],
    draftKey: input.draftKey,
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
  });
  const image = images[0];
  if (image === undefined) throw new ChatImageUploadError(undefined, "Your image could not be prepared for this chat. Try again.");
  return image;
}

/** Saves image bytes in Puffle before the Eve request can hand them to a sandbox. */
export async function storeChatImageAttachments(input: {
  readonly attachments: readonly ComposerAttachment[];
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<readonly StoredChatImageAttachment[]> {
  if (input.attachments.length === 0) return [];
  // One request per image keeps every body under the deployment's request
  // size cap: a max-size image is already about four megabytes once base64
  // wrapped, so a batch of them overflows it and the upload fails before any
  // response exists to read.
  const settled = await Promise.allSettled(
    input.attachments.map(async (attachment) =>
      storeChatImageAttachment({
        attachment,
        draftKey: input.draftKey,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId })
      })
    )
  );
  const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure !== undefined) {
    if (input.sessionId === undefined) {
      try {
        const response = await fetch("/api/chats/attachments", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ draftKey: input.draftKey })
        });
        if (!response.ok) console.warn("chat attachment cleanup was not accepted", { status: response.status });
      } catch (cause) {
        console.warn("chat attachment cleanup could not reach the server", cause);
      }
    }
    throw failure.reason;
  }
  return settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
}

async function storeChatImagesRequest(input: {
  readonly attachments: readonly ComposerAttachment[];
  readonly draftKey: string;
  readonly sessionId?: string;
}): Promise<readonly StoredChatImageAttachment[]> {
  const response = await fetch("/api/chats/attachments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      attachments: input.attachments,
      ...(input.sessionId === undefined ? { draftKey: input.draftKey } : { sessionId: input.sessionId })
    })
  });
  const body = await response.json().catch(() => null) as { images?: unknown; error?: unknown } | null;
  const code = typeof body?.error === "string" ? body.error : undefined;
  if (!response.ok || !Array.isArray(body?.images)) {
    throw new ChatImageUploadError(code, code === "image_storage_unavailable"
      ? "Your image could not be saved. Try again."
      : "Your image could not be prepared for this chat. Try again.");
  }
  const images: StoredChatImageAttachment[] = [];
  for (const value of body.images) {
    if (typeof value !== "object" || value === null) throw new ChatImageUploadError(undefined, "Your image could not be prepared for this chat. Try again.");
    const image = value as Record<string, unknown>;
    if (
      typeof image.id !== "string" || !/^upload:[a-f0-9]{64}$/.test(image.id)
      || typeof image.mediaType !== "string" || !image.mediaType.startsWith("image/")
      || (image.filename !== undefined && typeof image.filename !== "string")
    ) throw new ChatImageUploadError(undefined, "Your image could not be prepared for this chat. Try again.");
    images.push({
      id: image.id,
      mediaType: image.mediaType,
      ...(typeof image.filename === "string" ? { filename: image.filename } : {})
    });
  }
  if (images.length !== input.attachments.length) throw new ChatImageUploadError(undefined, "Your image could not be prepared for this chat. Try again.");
  return images;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The console is served by the eve app itself, so eve's session routes live at
 * /eve/v1/* on this same origin. The eve runtime verifies the clerk session
 * itself, and it is handed a token resolved per request rather than the session
 * cookie, because a clerk session token lives about a minute and the cookie can
 * be the stale one.
 */
export function eveAuth(token: SessionToken, sessionId?: string): {
  bearer: (options?: { forceRefresh?: boolean; streamSignal?: AbortSignal }) => Promise<string>
} {
  return { bearer: (options) => {
    const signal = options?.streamSignal;
    const resolve = async () => {
      try { return await resolveSessionToken(token, options?.forceRefresh, signal); }
      catch (cause) {
        if (sessionId !== undefined && !signal?.aborted) {
          dispatchChatTrace(sessionId, { phase: "stream", reason: "stream_failure", status: "error",
            request_stage: "auth", ...chatErrorDetails(cause) });
        }
        throw cause;
      }
    };
    // Only the durable stream opts into read recovery. Message submissions keep
    // bounded preflight checks and are never replayed to repair a viewing stream.
    return signal === undefined ? resolve() : recoverChatRead(resolve, signal);
  } };
}

/** Whether the browser knows Eve rejected a Goal start or must recover its idempotent create. */
export class GoalSessionCreateError extends Error {
  constructor(
    readonly delivery: "rejected" | "uncertain",
    message: string
  ) {
    super(message);
    this.name = "GoalSessionCreateError";
  }
}

/**
 * Starts a new Goal Mode chat through Eve's create route with an operation id.
 * Eve scopes that id to the authenticated Clerk principal, so an ambiguous
 * browser retry returns the original session instead of creating another one.
 */
export async function startGoalSession(input: {
  getToken: SessionToken;
  draftKey: string;
  message: string;
}): Promise<string> {
  const token = await resolveSessionToken(input.getToken);
  let response: Response;
  try {
    response = await fetch("/eve/v1/session", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...browserTimeZoneHeaders(),
        "x-puffle-draft-key": input.draftKey,
        "x-puffle-goal-start-draft-key": input.draftKey
      },
      body: JSON.stringify({ message: input.message, operationId: input.draftKey })
    });
  } catch {
    throw new GoalSessionCreateError(
      "uncertain",
      "Puffle could not confirm whether Goal Mode started. Try Start Goal again to safely recover this chat."
    );
  }
  const body = await response.json().catch(() => null) as { sessionId?: unknown; error?: unknown } | null;
  if (!response.ok) {
    const delivery = response.status >= 500 || response.status === 408 || response.status === 409 || response.status === 429
      ? "uncertain"
      : "rejected";
    throw new GoalSessionCreateError(
      delivery,
      delivery === "rejected" && typeof body?.error === "string"
        ? body.error
        : "Puffle could not confirm whether Goal Mode started. Try Start Goal again to safely recover this chat."
    );
  }
  if (typeof body?.sessionId !== "string" || body.sessionId.length === 0) {
    throw new GoalSessionCreateError(
      "uncertain",
      "Puffle could not confirm whether Goal Mode started. Try Start Goal again to safely recover this chat."
    );
  }
  return body.sessionId;
}

function eveClient(token: SessionToken, sessionId?: string): Client {
  return new Client({
    auth: eveAuth(token, sessionId),
    headers: () => ({ ...replayHeaders(), ...browserTimeZoneHeaders() }),
    baseUrl: window.location.origin
  });
}

/**
 * Where a chat sits in the durable stream of the eve session it is bound to.
 * Eve's own cursor pins a session id, and a draft chat is bound to no session
 * until its first message, so the id is optional here. `waiting` records that
 * the session's last boundary was `session.waiting`, which is what says eve
 * will take another message on it right now, while a turn is still running
 * between `turn.started` and that boundary.
 */
export interface ChatSessionState {
  readonly sessionId?: string;
  readonly streamIndex: number;
  readonly inbox?: string;
  readonly waiting?: boolean;
  /**
   * Set once the session's own stream said it ended: `session.completed` or
   * `session.failed` with nothing reopening it. Eve answers a send on such a
   * session with `session_not_active`, and it is the only thing that retires a
   * chat: a session id is addressable for as long as the session lives, so not
   * having seen a waiting boundary yet says nothing about whether it does.
   */
  readonly closed?: boolean;
}

export interface ChatHydration {
  readonly events: readonly MessageStreamEvent[];
  readonly nativeEvents?: readonly SessionStreamEvent[];
  readonly nativeState?: ConversationState;
  readonly session: ChatSessionState;
  /**
   * How many of `events` came from sessions this chat has already outlived.
   * They render as transcript, but the cursor in `session` counts only the
   * events of the session currently taking messages.
   */
  readonly priorCount?: number;
  /**
   * Set when this chat's last session died: the transcript stands, no session
   * is bound yet, and the next message starts a fresh one behind the same chat.
   */
  readonly continuedFrom?: string;
  /**
   * Set when this page starts inside a turn, because the byte budget ended it
   * there. The start of that turn is older history, so the page alone cannot
   * say whether the turn is one eve is still running: see
   * {@link hydrationLiveTurnId}.
   */
  readonly midTurn?: boolean;
  /** Oldest contiguous event in this replay. Zero means its beginning was read. */
  readonly beforeIndex?: number;
  /** Question controls recovered before the contiguous page, kept in stream order. */
  readonly recoveredInputCount?: number;
}

/** An empty chat: no session exists until the first message is sent. */
export const EMPTY_HYDRATION: ChatHydration = { events: [], session: { streamIndex: 0 } };

/**
 * Raw-event budget when reopening a running chat, allowing one indivisible
 * event to cross the limit. A page can end inside streamed text; the UI marks
 * that partial prefix until its full completion event arrives.
 */
export const TRANSCRIPT_PAGE_BYTE_BUDGET = 300_000;

/**
 * The most durable events one backward transcript request reads. Eve serves a
 * range in a single response, so a page costs a handful of requests instead of
 * one per event: a long answer is thousands of events, and one request each is
 * tens of minutes on a chat that opens instantly with ranges. A block stays
 * small for potentially large completion events. Small delta events can use a
 * larger block, still limited by the remaining byte allowance.
 */
const TRANSCRIPT_BLOCK_EVENTS = 64;
/** The share of a page's byte budget not worth another round of shrinking reads to fill. */
const PAGE_BUDGET_TAIL = 1 / 8;

/**
 * How long a replay can go without a new event before the chat is called
 * unreadable. A bounded read stops at the durable tail the stream reported when
 * it opened, so a session whose events never arrive leaves the read waiting on
 * a tail it will never reach. Large transcripts keep events arriving, so a
 * stall timeout gives them time without letting a dead stream hold the console
 * on "Opening chat...".
 */
const REPLAY_TIMEOUT_MS = 20_000;
/**
 * How long a ranged read may wait for response headers before it is asked once
 * more. Healthy reads answer in a second or two; this stays well above that
 * and below the replay's idle timeout, which would otherwise end it first.
 */
const STREAM_READ_HEADERS_MS = 12_000;

/** A short tail is enough to find a turn's final answer and terminal event. */
const STATUS_TAIL_EVENTS = 32;

/**
 * Eve appends the session boundary immediately after the turn's terminal
 * event, so a boundary that stays missing across this many status probes was
 * never emitted at all. At the 10s live-turn probe cadence this is about a
 * minute: long enough that a real write gap has closed, short enough that the
 * window does not wedge behind a boundary that will never arrive.
 */
const MISSING_BOUNDARY_PROBES = 6;

/**
 * A turn whose stream grew since the last probe is still writing, so its
 * terminal cannot be buried behind the tail yet and the walk back is skipped.
 * Leftovers a redelivery keeps appending also grow the stream, so the walk
 * still runs after this many skipped probes in a row (about a minute).
 */
const GROWING_PROBES_BEFORE_WALK = 6;

/** Status proven by Eve's durable stream, with the turn it belongs to. */
export interface SettledRunStatus {
  readonly sequence: number;
  readonly status: "done" | "failed" | "waiting";
  /** Older durable events recovered outside the visible transcript page. */
  readonly boundaryEvents?: readonly MessageStreamEvent[];
  /**
   * Whether the events seen include the settled turn's own `turn.started`.
   * Only then is the window's view of its open required input complete: a
   * done answer without it can have missed the card the turn left open.
   */
  readonly turnStartObserved?: boolean;
}

type StreamOrder = readonly [line: number, fact: number, projection: number];

function streamOrder(event: MessageStreamEvent, fallback: number): StreamOrder {
  return [event.meta?.position?.line ?? fallback, event.meta?.position?.index ?? 0, event.meta?.projection ?? 0];
}

function streamBefore(left: StreamOrder | undefined, right: StreamOrder | undefined): boolean {
  return left !== undefined && right !== undefined && (left[0] < right[0]
    || left[0] === right[0] && (left[1] < right[1] || left[1] === right[1] && left[2] < right[2]));
}

interface RunBoundarySearch {
  readonly turnId: string;
  readonly sequence: number;
  beforeIndex: number;
  tailIndex: number;
  averageBytes: number;
  boundary?: MessageStreamEvent;
  boundaryIndex?: StreamOrder;
  terminal?: Extract<MessageStreamEvent, { type: "turn.cancelled" | "turn.completed" | "turn.failed" }>;
  terminalIndex?: StreamOrder;
  failedTurnStart?: { readonly event: MessageStreamEvent; readonly index: StreamOrder };
  /** Probes that found this turn's terminal but no session boundary. */
  missingBoundaryProbes?: number;
  /** A different turn's events were reached while paging back. */
  competingTurn?: boolean;
  /** Probes in a row that skipped the walk back because the turn was still writing. */
  growingProbes?: number;
}

/** Only cursors and a boundary event survive between bounded status probes. */
export type RunStatusRecovery = Map<string, RunBoundarySearch>;

export interface SettledRunReadOptions {
  /** Scoped to the mounted chat or tenant; preserves progress between probes. */
  readonly recovery?: RunStatusRecovery;
  /**
   * Wait until Eve has durably closed the turn's session boundary. The wait
   * is bounded: after {@link MISSING_BOUNDARY_PROBES} probes that found the
   * terminal but no boundary, the turn settles without one. That bound needs
   * `recovery`, so probes sharing one map keep their count between calls.
   */
  readonly requireSessionBoundary?: boolean;
  /** Stops the bounded read when its chat or console is no longer mounted. */
  readonly signal?: AbortSignal;
}

/** How often a running replay reports what it has, at most. */
const REPLAY_PROGRESS_MS = 120;

/**
 * A turn is durable on the runtime, while the browser's stream is only its
 * live view. A short network loss, tab suspension, or service recycle must
 * therefore keep reading from the durable cursor instead of declaring the
 * turn finished and allowing a later message to overtake it.
 *
 * Eve's default gives up after five idle reconnects, which lasts only seconds
 * once a connection has been dropped. About five minutes covers a service
 * recycle or a short network loss without hiding a permanent server failure
 * for hours.
 */
export const LIVE_TURN_RECONNECT_POLICY: StreamReconnectPolicy = {
  // Only failures that explicitly describe a transient gateway or early-data
  // condition get the long retry window. A missing session, conflict, or
  // application error must surface instead of looking like a network outage.
  retryableStatuses: [425, 502, 503, 504],
  baseDelayMs: 250, maxAttempts: 75, maxDelayMs: 4_000
};

/** Checks that the same authenticated Eve service serving the stream is reachable. */
export async function checkEveConnection(token: SessionToken, signal: AbortSignal): Promise<void> {
  const response = await eveClient(token).fetch("/eve/v1/health", { signal });
  if (response.ok) return;
  throw new ClientError(response.status, await response.text(), response.headers);
}

export interface ReplayOptions {
  /**
   * A prefix of this chat's stream that is already held, so the read asks only
   * for what came after it. The stream is append-only, which is what makes
   * reopening a chat a short read rather than the whole transcript again.
   */
  readonly from?: ChatHydration;
  /**
   * Reports the hydration read so far, so a long chat draws while older events
   * arrive instead of after. Forward replay calls at most every
   * {@link REPLAY_PROGRESS_MS}; backward pages report after each bounded range.
   */
  readonly onProgress?: (hydration: ChatHydration) => void;
  /**
   * Drops the read. Switching chats abandons the one being read, and a read
   * nobody is waiting for still holds a connection and still pulls the rest of
   * a transcript across: cancelling it is what stops a walk through the sidebar
   * from leaving a request open per chat it passed through.
   */
  readonly signal?: AbortSignal;
  /** Target serialized bytes per read. Native commits are indivisible. */
  readonly pageByteBudget?: number;
  /** The chat's runtime status from the sidebar index, used to disambiguate a
   * mid-turn page when the durable stream is too long to scan in full. */
  readonly status?: ConversationStatus;
  /** The durable sequence that the stored {@link status} was written for. Only
   * settle an otherwise-uncertain page when the stored sequence is at least as
   * new as the turn it begins inside. */
  readonly runSequence?: number;
  /** Complete authorized saved history covers this cancelled reasoning suffix.
   * Read dynamically so a concurrent history response can end raw repair. */
  readonly hasCancelledReasoningPrefix?: (events: readonly MessageStreamEvent[]) => boolean;
  /** Saved history already holds this session's turn at this sequence, so a
   * page can stop at the newest turn's start instead of reading back into it.
   * Read dynamically: saved history and the page load at the same time. */
  readonly holdsSavedTurn?: (sequence: number) => boolean;
}

/**
 * Replays the live suffix of a running chat. Finished transcript turns come
 * from Postgres; this path exists only to reconnect to work still in progress.
 */
/** No stream activity for the replay timeout: the read is abandoned and retried from its start. */
function traceReplayStall(sessionId: string, step: "page" | "resume", startedAt: number): void {
  dispatchChatTrace(sessionId, { phase: "replay", replay_step: step, status: "failed", reason: "timeout", abort_source: "timeout",
    duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
    ...traceEnvironment() });
}

export async function hydrateChat(
  sessionId: string,
  token: SessionToken,
  options: ReplayOptions = {}
): Promise<ChatHydration> {
  const startedAt = performance.now();
  if (options.from === undefined) {
    const stall = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined = undefined;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => stall.abort(), REPLAY_TIMEOUT_MS);
    };
    const signal = options.signal === undefined ? stall.signal : AbortSignal.any([stall.signal, options.signal]);
    let hydration: ChatHydration;
    try {
      resetIdle();
      hydration = await readTranscriptPage(sessionId, token, {
        pageByteBudget: options.pageByteBudget,
        signal,
        status: options.status,
        runSequence: options.runSequence,
        hasCancelledReasoningPrefix: options.hasCancelledReasoningPrefix,
        holdsSavedTurn: options.holdsSavedTurn,
        onActivity: resetIdle,
        onProgress: options.onProgress
      });
    } catch (cause: unknown) {
      // Leaving a chat is expected and must not turn into an error that belongs
      // to the destination. Preserve this read's timeout type so read recovery
      // can reconnect without removing the provisional workspace and composer.
      if (options.signal?.aborted === true) throw cause;
      if (stall.signal.aborted) {
        traceReplayStall(sessionId, "page", startedAt);
        throw new DOMException("This chat did not load.", "TimeoutError");
      }
      throw cause;
    } finally {
      clearTimeout(idle);
    }
    recordTranscriptMetric({
      duration: performance.now() - startedAt,
      events: hydration.events.length,
      name: "hydrate",
      sessionId
    });
    return hydration;
  }

  const from = options.from;
  const held = from.events;
  const events: MessageStreamEvent[] = [...held];
  const priorCount = from.priorCount ?? 0;
  const stall = new AbortController();
  let idle: ReturnType<typeof setTimeout> | undefined = undefined;
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stall.abort(), REPLAY_TIMEOUT_MS);
  };
  const signal = options.signal === undefined ? stall.signal : AbortSignal.any([stall.signal, options.signal]);
  const client = eveClient(token, sessionId);
  const nativeSession = client.sessions.attach(sessionId, { streamIndex: from.nativeEvents === undefined ? 0 : from.session.streamIndex, inbox: from.session.inbox });
  const history = new NativeChatHistory(nativeSession, from.nativeEvents);
  let reported = performance.now();
  const replay = async (id: string, startIndex: number, retired: boolean) => {
    resetIdle();
    for await (const commit of history.read({ follow: false, signal, startIndex })) {
      resetIdle();
      // A retired session's ids are qualified with the session they belong to,
      // or its turns would collide with the live session's in the reducer.
      events.push(...commit.events.map(event => retired ? namespaceSessionEvent(id, event) : event));
      if (options.onProgress === undefined) continue;
      const now = performance.now();
      if (now - reported < REPLAY_PROGRESS_MS) continue;
      reported = now;
      const currentEvents = events.slice(priorCount);
      options.onProgress({
        ...from,
        events: [...events],
        nativeEvents: history.nativeEvents,
        nativeState: commit.state,
        midTurn: from.midTurn,
        priorCount,
        session: {
          ...replayCursor(sessionId, currentEvents),
          streamIndex: history.cursor,
          inbox: nativeSession.state.inbox ?? from.session.inbox
        }
      });
    }
    // A dropped read ends the same way a finished one does, so a prefix that
    // stopped early would otherwise be handed back as the whole chat.
    signal.throwIfAborted();
  };
  try {
    // A page may intentionally start in the middle of the live session. Its
    // durable stream cursor, not the number of events the page happens to
    // render, is what says where a re-open should resume.
    await replay(sessionId, from.session.streamIndex, false);
  } catch (cause: unknown) {
    if (options.signal?.aborted === true) throw cause;
    if (stall.signal.aborted) {
      traceReplayStall(sessionId, "resume", startedAt);
      throw new DOMException("This chat did not load.", "TimeoutError");
    }
    throw cause;
  } finally {
    clearTimeout(idle);
  }
  recordTranscriptMetric({
    duration: performance.now() - startedAt,
    events: events.length,
    name: "hydrate",
    sessionId
  });
  const currentEvents = events.slice(priorCount);
  return {
    events,
    nativeEvents: history.nativeEvents,
    nativeState: history.state,
    midTurn: from.midTurn,
    beforeIndex: from.beforeIndex,
    recoveredInputCount: from.recoveredInputCount,
    priorCount,
    session: { ...replayCursor(sessionId, currentEvents), streamIndex: history.cursor,
      inbox: nativeSession.state.inbox ?? from.session.inbox }
  };
}

/**
 * Opens a settled chat at Eve's durable tail without downloading its event
 * body. Completed display messages live in Postgres; the live hook needs only
 * this cursor so the next turn continues the existing Eve session.
 */
export async function hydrateChatCursor(
  sessionId: string,
  token: SessionToken,
  signal?: AbortSignal
): Promise<ChatHydration> {
  const startedAt = performance.now();
  const streamIndex = await streamTailLength(token, sessionId, signal);
  recordTranscriptMetric({
    duration: performance.now() - startedAt,
    events: 0,
    name: "hydrate",
    sessionId
  });
  return {
    events: [],
    session: { sessionId, streamIndex, waiting: true }
  };
}

/** Small replay and recovery events can share a request within the byte budget. */
const STREAMED_STEP_BLOCK_EVENTS = 1_024;
/** Where a page's delta blocks start before doubling toward the limit above. */
const FIRST_STREAMED_BLOCK_EVENTS = 256;

function startsInsideStreamedStep(events: readonly MessageStreamEvent[]): boolean {
  const first = events[0];
  return first?.type === "message.appended"
    || first?.type === "reasoning.appended"
    || first?.type === "action.input.appended";
}

/**
 * Whether eve holds the open turn on a person. Since eve 0.69 a question,
 * approval, or sign-in parks the turn with `turn.waiting` instead of ending
 * it: the store stays "streaming", but the chat waits on its reader exactly as
 * it did when the wait ended the turn, and answers and that person's messages
 * reach the held turn.
 */
export function isHeldOnInput(
  conversation: ConversationState | undefined,
  events: readonly MessageStreamEvent[] = []
): boolean {
  return conversation === undefined ? heldAtStreamTail(events)
    : activity(conversation.view).kind === "waiting-on-interaction";
}

/**
 * Eve's conversation state learns a turn from its `turn.started`. A reload of
 * a long turn opens on a page that begins after it, so the store has no active
 * turn and only the stream says the turn is held: its latest event, past the
 * requests the hold announced, is the hold itself.
 */
function heldAtStreamTail(events: readonly MessageStreamEvent[]): boolean {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at]!;
    if (event.type === "input.requested" || event.type === "approval.candidate"
      || event.type === "authorization.required") continue;
    return isHeldOnPerson(event);
  }
  return false;
}

/** Whether a bounded replay is missing the beginning of a streamed artifact. */
export function hasPartialStreamPrefix(events: readonly MessageStreamEvent[]): boolean {
  const first = events[0];
  if (first === undefined || !startsInsideStreamedStep(events)) return false;
  const prefix = first as Extract<MessageStreamEvent, { type: "message.appended" | "reasoning.appended" | "action.input.appended" }>;
  return !events.some((event) => {
    if (!("data" in event) || event.data === undefined || !("stepIndex" in event.data)
      || event.data.stepIndex !== prefix.data.stepIndex
      || event.data.turnId !== prefix.data.turnId
      || event.data.sequence !== prefix.data.sequence) return false;
    if (prefix.type === "message.appended") return event.type === "message.completed" && event.data.message !== null;
    if (prefix.type === "reasoning.appended") return event.type === "reasoning.completed";
    return event.type === "actions.requested" && event.data.actions.some((action) => action.callId === prefix.data.callId);
  });
}

/**
 * How many events to ask for next, given what an event has cost so far. A range
 * is one response, so a block of events that turn out to be megabytes each
 * would spend far more than the page has left before the page could stop it.
 * The first read of a page measures a single event, and every later block is
 * worth about what is left of the budget: still a handful of requests for the
 * small events a streamed answer is made of.
 */
function blockEvents(remaining: number, averageBytes: number, maxEvents = TRANSCRIPT_BLOCK_EVENTS): number {
  if (averageBytes <= 0) return 1;
  return Math.min(maxEvents, Math.max(1, Math.floor(remaining / averageBytes)));
}

/**
 * Reads only the current running turn. Completed turns render from Postgres,
 * so a regular Eve stream is touched only while a chat is actively working.
 * The stream is ordered oldest first, so this asks for its tail and then reads
 * bounded blocks backwards until it has enough of the live suffix to render.
 *
 * The budget is what ends a page, including in the middle of a turn. A single
 * answer can be tens of thousands of events on its own, so a page that had to
 * reach the start of the turn it lands in would be unbounded again. Eve's
 * append events carry deltas, so a bounded page can show only the latest part
 * of an unfinished artifact. Its completion event supplies the full content;
 * hasPartialStreamPrefix lets the UI label the suffix until that arrives.
 */
async function readTranscriptPage(
  sessionId: string,
  token: SessionToken,
  options: Pick<ReplayOptions, "pageByteBudget" | "signal" | "status" | "runSequence" | "hasCancelledReasoningPrefix" | "holdsSavedTurn"> & {
    readonly beforeIndex?: number;
    readonly turnSequence?: number;
    readonly onActivity?: () => void;
    readonly onProgress?: ReplayOptions["onProgress"];
  }
): Promise<ChatHydration> {
  const budget = options.pageByteBudget ?? TRANSCRIPT_PAGE_BYTE_BUDGET;
  const events: MessageStreamEvent[] = [];
  let bytes = 0;
  let averageBytes = 0;
  let native = false;
  const tail = options.beforeIndex ?? await streamTailLength(token, sessionId, options.signal, options.onActivity,
    version => { native = version === "27"; });
  if (native) {
    const start = Math.max(0, tail - 1);
    const session = eveClient(token).sessions.attach(sessionId, { streamIndex: start });
    const history = new NativeChatHistory(session);
    const page: MessageStreamEvent[] = [];
    try {
      for await (const commit of history.read({ follow: false, signal: options.signal, maxBytes: budget })) {
        options.onActivity?.();
        page.push(...commit.events);
      }
    } catch (cause) {
      if (!(cause instanceof RangeError) || budget === 0 || !/^Session stream exceeded its (body byte|source line) limit\.$/.test(cause.message)) throw cause;
      return recoverNativeTurn(sessionId, token, tail, tail, [], budget, options);
    }
    const started = history.nativeEvents.some(event => event.type === "turn.started");
    if (start > 0 && !started) return recoverNativeTurn(sessionId, token, history.cursor, start, history.nativeEvents, budget, options);
    const waiting = activeTurn(history.state.view) === undefined || activity(history.state.view).kind === "waiting-on-interaction";
    return { events: page, nativeEvents: history.nativeEvents, nativeState: history.state, beforeIndex: 0, midTurn: false, session: {
      ...session.state, streamIndex: history.cursor,
      ...(history.closed ? { closed: true } : waiting ? { waiting: true } : {})
    } };
  }
  let end = tail;
  const status = options.status;
  // A running turn's start is usually near the tail. Delta blocks grow from
  // a few hundred events (the one-event measuring read counts as the first
  // step), so a short turn costs one or two reads instead of one wide read
  // that mostly holds older turns saved history already has.
  let blockCeiling = FIRST_STREAMED_BLOCK_EVENTS;
  // The newest turn in the page, and whether the page reached its start.
  let newestSequence: number | undefined;
  let newestStarted = false;

  while (end > 0) {
    const streamed = startsInsideStreamedStep(events);
    const remaining = Math.max(budget - bytes, 1);
    const ceiling = streamed ? Math.min(STREAMED_STEP_BLOCK_EVENTS, blockCeiling) : TRANSCRIPT_BLOCK_EVENTS;
    const start = Math.max(0, end - blockEvents(remaining, averageBytes, ceiling));
    const read = await readStreamEvents(token, sessionId, start, end - start, remaining, options.signal, options.onActivity);
    blockCeiling *= 2;
    const block = read.events;
    // The advertised tail still contains this range. Retry the read instead
    // of advancing past missing events or projecting an empty mid-turn page.
    if (block.length === 0) throw new DOMException("This chat ended its transcript stream before the reported cursor.", "TimeoutError");
    averageBytes = Math.ceil(block.reduce((total, event) => total + serializedEventBytes(event), 0) / block.length);
    // The range held more bytes than the page has left, so the read stopped
    // partway. Its oldest events cannot be kept: the events above them were
    // never read, and keeping them would leave that hole in the page. Ask again
    // for the block size these events say fits.
    if (!read.complete) {
      // Near the end of the budget that search costs a handful of reads for
      // each event it gains: every smaller range is cut short again, by events
      // that only get larger towards the tail. The page is bounded either way,
      // so end it here rather than spend seconds filling its last few percent.
      if (events.length > 0 && remaining <= budget * PAGE_BUDGET_TAIL) break;
      continue;
    }
    let full = false;
    for (let index = block.length - 1; index >= 0; index -= 1) {
      if (bytes >= budget) {
        full = true;
        break;
      }
      const event = block[index]!;
      const sequence = eventTurn(event).sequence;
      if (options.beforeIndex !== undefined && sequence !== undefined && sequence !== options.turnSequence) {
        end = 0;
        full = true;
        break;
      }
      // The page reached the end or start of an older turn after the newest
      // turn's own start. Once saved history holds that turn, the page has
      // all it needs: a running turn's page would otherwise read on through
      // the whole previous turn before the chat can paint. It begins at the
      // newest turn's first start, which keeps a turn Eve started again after
      // ending it whole, as the settled rule below does.
      if (options.beforeIndex === undefined && newestStarted && sequence !== undefined && sequence < newestSequence!
        && (isTurnTerminal(event) || event.type === "turn.started") && options.holdsSavedTurn?.(sequence) === true) {
        const first = events.findIndex(item => item.type === "turn.started" && eventTurn(item).sequence === newestSequence);
        for (const dropped of events.splice(0, first)) bytes -= serializedEventBytes(dropped);
        end += first;
        full = true;
        break;
      }
      if (sequence !== undefined && (newestSequence === undefined || sequence > newestSequence)) {
        newestSequence = sequence;
        newestStarted = false;
      }
      if (event.type === "turn.started" && sequence === newestSequence) newestStarted = true;
      events.unshift(event);
      bytes += serializedEventBytes(event);
      end = start + index;
      // The latest settled turn is complete once its own start is present.
      // Earlier turns belong to stored history, not composer readiness. A
      // repeated start after a terminal does not meet this condition.
      if (options.beforeIndex === undefined && event.type === "turn.started" && events.some(item =>
        isTurnTerminal(item) && item.data.turnId === event.data.turnId && item.data.sequence === event.data.sequence
      )) {
        full = true;
        break;
      }
    }
    options.onProgress?.({
      events: [...events],
      midTurn: end > 0 && events[0]?.type !== "turn.started",
      session: { ...replayCursor(sessionId, events), streamIndex: tail }
    });
    if (full || options.hasCancelledReasoningPrefix?.(events)) break;
    // Once the budget is spent, stop instead of making another read just to
    // discover the next event will not fit. This keeps the page count low and
    // avoids one-event trailing requests.
    if (bytes >= budget) break;
  }

  if (options.beforeIndex !== undefined) {
    return { events, beforeIndex: end, session: { sessionId, streamIndex: tail } };
  }

  // A page that lands inside a turn can start after the cards it parked: the
  // `input.requested` that asked a question and any `input.resolved` that
  // answered one are control state the live suffix must still render even when
  // the rest of the turn fell outside the page. The boundary lookback below
  // already walks that region, so it carries a collector; when the page's own
  // events settle the turn and no lookback runs, a bounded walk of its own
  // recovers them instead.
  const cutTurnId = end > 0 && events.length > 0 && events[0]!.type !== "turn.started" ? eventTurn(events[0]!).turnId : undefined;
  const recoveredInputs: MessageStreamEvent[] = [];
  let boundaryWalked = false;

  let midTurn = end > 0 && events[0]?.type !== "turn.started";
  let session: ChatSessionState = { ...replayCursor(sessionId, events), streamIndex: tail };
  if (midTurn) {
    // A page cut inside a turn cannot say on its own whether eve is still
    // running that turn. Its own events settle it when they reach a boundary,
    // or when its answer finished: a turn whose last word is a model message
    // that stopped for a reason other than a tool call is over, which is what
    // settles a page that begins inside the leftovers a redelivered turn wrote
    // after the boundary on the older page. Only then is the chat index the
    // authority, and the status it holds speaks for the turn this page begins
    // inside just when the durable sequence it was written for is at least as
    // new as that turn.
    const visibleBoundary = boundaryAt(events);
    const answered = visibleBoundary === "open" ? settledRunFromEvents(events, -1) : null;
    const firstTurn = eventTurn(events[0]);
    const firstSequence = firstTurn.sequence;
    const indexed =
      visibleBoundary === "open" && answered === null
      && status !== undefined && status !== "running" && status !== "queued"
      && firstSequence !== undefined && options.runSequence !== undefined
      && options.runSequence >= firstSequence
        ? status
        : undefined;
    const firstEvent = events[0];
    boundaryWalked =
      visibleBoundary === "open" && answered === null && indexed === undefined
      && firstTurn.turnId !== undefined
      && firstEvent !== undefined;
    // Collecting input events makes the walk cross terminal and settle
    // markers, so it can travel the whole remaining turn: the byte allowance
    // is no longer optional or hydration of a long completed turn reads
    // back to `turn.started` unboundedly. If it runs out, partial input
    // events still replay: a resolution without its request is an orphan
    // that matches no card, and a request whose resolution lies inside the
    // page still pairs across the cut.
    const earlier = boundaryWalked
        ? await earlierBoundary(token, sessionId, end, firstTurn.turnId!, options.signal, options.onActivity,
            LOOKBACK_BLOCK_BYTE_LIMIT,
            recoveredInputs)
        : null;
    if (
      visibleBoundary === "waiting"
      || answered?.status === "done" || answered?.status === "waiting"
      || earlier === "done"
      || indexed === "done" || indexed === "stopped" || indexed === "waiting"
    ) {
      midTurn = false;
      session = { ...session, waiting: true };
    } else if (visibleBoundary === "closed" || answered?.status === "failed" || earlier === "failed" || indexed === "failed") {
      midTurn = false;
      session = { ...session, closed: true };
    }
  }
  if (cutTurnId !== undefined && !boundaryWalked) {
    recoveredInputs.push(
      ...await recoverEarlierInputEvents(token, sessionId, end, cutTurnId, options.signal, options.onActivity,
        () => options.hasCancelledReasoningPrefix?.(events) === true)
    );
  }
  if (recoveredInputs.length > 0) events.unshift(...recoveredInputs);
  return { events, midTurn, session, beforeIndex: end, recoveredInputCount: recoveredInputs.length };
}

function latestNativeTurnStart(events: readonly SessionStreamEvent[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "turn.started") return event;
  }
  return undefined;
}

async function recoverNativeTurn(
  sessionId: string, token: SessionToken, tail: number, end: number,
  suffix: readonly SessionStreamEvent[], budget: number,
  options: Pick<ReplayOptions, "signal"> & { readonly onActivity?: () => void }
): Promise<ChatHydration> {
  const pages: (readonly SessionStreamEvent[])[] = [suffix];
  let lines = 1;
  let opening = latestNativeTurnStart(suffix);
  const admitted = new Set<string>();
  const consumed = new Map<string, Set<string>>();
  const index = (events: readonly SessionStreamEvent[]) => {
    for (const event of events) {
      if (event.type === "delivery.admitted") admitted.add(event.data.deliveryId);
      if (event.type === "delivery.consumed") {
        const ids = consumed.get(event.data.turnId) ?? new Set<string>();
        ids.add(event.data.deliveryId);
        consumed.set(event.data.turnId, ids);
      }
    }
  };
  index(suffix);
  const ready = () => opening?.type === "turn.started"
    && [...(consumed.get(opening.data.turnId) ?? [])].every(id => admitted.has(id))
    && (!("deliveryId" in opening.data.cause) || admitted.has(opening.data.cause.deliveryId));
  while (end > 0 && !ready()) {
    const start = Math.max(0, end - lines);
    const events: SessionStreamEvent[] = [];
    let cursor = start;
    while (cursor < end) {
      const page = await readNativeRange(token, sessionId, cursor, end, budget, options);
      for (const event of page.events) events.push(event);
      cursor = page.cursor;
    }
    opening ??= latestNativeTurnStart(events);
    index(events);
    pages.push(events);
    end = start;
    lines = Math.min(100_000, lines * 2);
  }
  if (opening !== undefined && !ready()) throw new Error("This chat is missing its turn's admitted delivery.");
  const session = eveClient(token).sessions.attach(sessionId, { streamIndex: 0 });
  const history = new NativeChatHistory(session);
  const events = history.replay(pages.reverse().flat(), tail);
  const waiting = activeTurn(history.state.view) === undefined || activity(history.state.view).kind === "waiting-on-interaction";
  return { events, nativeEvents: history.nativeEvents, nativeState: history.state, beforeIndex: 0, midTurn: false, session: {
    ...session.state, streamIndex: tail,
    ...(history.closed ? { closed: true } : waiting ? { waiting: true } : {})
  } };
}

async function readNativeRange(
  token: SessionToken, sessionId: string, start: number, end: number, budget: number,
  options: Pick<ReplayOptions, "signal"> & { readonly onActivity?: () => void }
): Promise<{ readonly events: readonly SessionStreamEvent[]; readonly cursor: number }> {
  const signal = options.signal ?? new AbortController().signal;
  const url = new URL(`/eve/v1/session/${encodeURIComponent(sessionId)}/stream`, window.location.origin);
  url.searchParams.set("includeTailIndex", "1");
  url.searchParams.set("follow", "false");
  const events: SessionStreamEvent[] = [];
  const reader = createEventReader();
  let cursor = start;
  let bytes = 0;
  return recoverChatRead(async () => {
    const stop = new AbortController();
    const readSignal = AbortSignal.any([stop.signal, signal]);
    url.searchParams.set("startIndex", String(cursor));
    options.onActivity?.();
    let transferred = 0;
    let response: Response | undefined;
    try {
      response = await fetchSessionStream(token, url, { cache: "no-store", signal: readSignal });
      if (!response.ok) throw new ClientError(response.status, await response.text(), response.headers);
      if (response.body === null) throw new Error("This chat returned no transcript stream.");
      for await (const record of readNdjsonStream(response.body, { signal: readSignal, onBytes: size => {
        options.onActivity?.();
        transferred += size;
        if (transferred > 32 * 1024 * 1024) throw new RangeError("Session stream exceeded its body byte limit.");
      } })) {
        if (record.kind === "invalid") throw new SyntaxError("Invalid session stream record.");
        if (record.kind === "transport") {
          if (record.record.$eve === "position") cursor = Math.max(cursor, Math.min(end, record.record.next));
        } else if (record.kind !== "unknown-transport") {
          const size = new TextEncoder().encode(JSON.stringify(record.line)).byteLength;
          // A commit is atomic. An oversized line gets its own page, never a clipped fact list.
          if (cursor > start && bytes + size > budget) return { events, cursor };
          events.push(...reader.read(record.line, cursor));
          cursor++;
          bytes += size;
        }
        if (cursor >= end || bytes >= budget) return { events, cursor };
      }
      readSignal.throwIfAborted();
      throw new DOMException("This chat ended its transcript stream before the reported cursor.", "TimeoutError");
    } finally {
      stop.abort();
      void response?.body?.cancel().catch(() => undefined);
    }
  }, signal);
}

/** A live suffix ends at its turn start; completed turns use saved history. */
export function hasEarlierLiveTurnPage(
  current: ChatHydration | null | undefined,
  storedTurns: readonly { readonly sourceSessionId: string; readonly turnSequence: number; readonly state?: string }[] = []
): boolean {
  if (!current?.beforeIndex) return false;
  const first = current.events.slice(current.recoveredInputCount ?? 0)
    .find(event => eventTurn(event).sequence !== undefined);
  const sequence = first === undefined ? undefined : eventTurn(first).sequence;
  return first?.type !== "turn.started" && !storedTurns.some(turn =>
    turn.state !== "running" && turn.sourceSessionId === current.session.sessionId && turn.turnSequence === sequence);
}

/** Reads one bounded earlier page; the caller retains its current live state. */
export function readEarlierChatPage(
  current: ChatHydration,
  token: SessionToken,
  options: Pick<ReplayOptions, "pageByteBudget" | "signal"> = {}
): Promise<ChatHydration> {
  const sessionId = current.session.sessionId;
  if (sessionId === undefined || !hasEarlierLiveTurnPage(current)) return Promise.resolve({ events: [], beforeIndex: 0, session: current.session });
  const firstTurnEvent = current.events.slice(current.recoveredInputCount ?? 0)
    .find(event => eventTurn(event).sequence !== undefined);
  const read = async () => {
    const stalled = new AbortController();
    let idle: ReturnType<typeof setTimeout> | undefined;
    const onActivity = () => {
      clearTimeout(idle);
      idle = setTimeout(() => stalled.abort(), REPLAY_TIMEOUT_MS);
    };
    const signal = options.signal === undefined ? stalled.signal : AbortSignal.any([options.signal, stalled.signal]);
    try {
      onActivity();
      return await readTranscriptPage(sessionId, token, {
        ...options, signal, onActivity, beforeIndex: current.beforeIndex,
        turnSequence: firstTurnEvent === undefined ? undefined : eventTurn(firstTurnEvent).sequence
      });
    } catch (cause) {
      if (options.signal?.aborted) throw cause;
      if (stalled.signal.aborted) throw new DOMException("This chat did not load.", "TimeoutError");
      throw cause;
    } finally { clearTimeout(idle); }
  };
  return options.signal === undefined ? read() : recoverChatRead(read, options.signal);
}

/** Replace recovered controls with their canonical events as paging reaches them. */
export function prependChatReplayPage(current: ChatHydration, page: ChatHydration): ChatHydration {
  const ids = new Set(page.events.map(event => event.meta?.id));
  const recovered = current.events.slice(0, current.recoveredInputCount ?? 0)
    .filter(event => event.meta?.id === undefined || !ids.has(event.meta.id));
  return {
    ...current,
    beforeIndex: page.beforeIndex,
    recoveredInputCount: recovered.length,
    events: [...recovered, ...page.events, ...current.events.slice(current.recoveredInputCount ?? 0)]
  };
}

/** The hook repeats its seed; keep each canonical event once across both copies. */
export function appendChatReplayEvents(
  replayed: readonly MessageStreamEvent[], live: readonly MessageStreamEvent[]
): readonly MessageStreamEvent[] {
  const seen = new Set<string | MessageStreamEvent>();
  return [...replayed, ...live].filter(event => {
    const key = event.meta?.id ?? event;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Eve returns the tail in headers before the response body is consumed. */
async function streamTailLength(
  token: SessionToken,
  sessionId: string,
  signal?: AbortSignal,
  onActivity?: () => void,
  onVersion?: (version: string | null) => void
): Promise<number> {
  const url = new URL(`/eve/v1/session/${encodeURIComponent(sessionId)}/stream`, window.location.origin);
  url.searchParams.set("includeTailIndex", "1");
  const stop = new AbortController();
  const traced = traceStreamRead(sessionId, "tail");
  onActivity?.();
  let response: Response;
  try {
    response = await fetchSessionStream(token, url, {
      cache: "no-store",
      signal: signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])
    }, tracedFetch(traced));
  } catch (cause) {
    traced.fail(cause, signal);
    throw cause;
  }
  traced.responded(response.status);
  onActivity?.();
  try {
    if (!response.ok) throw new ClientError(response.status, await response.text(), response.headers);
    onVersion?.(response.headers.get("x-eve-stream-version"));
    const tail = response.headers.get("x-eve-stream-tail-index");
    if (tail === null || !/^-?\d+$/.test(tail) || Number(tail) < -1) {
      throw new Error("This chat cannot report its transcript cursor.");
    }
    traced.finish({ events: 0, bytes: 0, complete: true });
    return Number(tail) + 1;
  } catch (cause) {
    traced.fail(cause, signal);
    throw cause;
  } finally {
    // Eve's stream remains open for its idle window. Abort locally once the
    // header is known instead of making first paint wait for server cleanup.
    stop.abort();
    void response.body?.cancel().catch(() => undefined);
  }
}

/**
 * Reads a bounded range of NDJSON events and aborts Eve's otherwise open
 * stream. `byteLimit` bounds the transfer as well as the count: a range whose
 * events are far larger than expected stops there, reported as incomplete so
 * the caller can ask for fewer instead of holding a partial range.
 */
async function readStreamEvents(
  token: SessionToken,
  sessionId: string,
  startIndex: number,
  limit: number,
  byteLimit: number,
  signal?: AbortSignal,
  onActivity?: () => void
): Promise<{ readonly bytes: number; readonly complete: boolean; readonly events: MessageStreamEvent[] }> {
  // A request can be lost on its way out and never answer. With nothing but
  // the replay's idle timeout to end it, that one read fails the whole replay
  // and discards every read before it. A ranged read is safe to repeat, so the
  // first try gets a short limit to produce response headers and is asked
  // once more if it does not. The limit never applies to the body: a slow
  // stream that keeps delivering stays under the replay's own idle deadline.
  const unanswered = new AbortController();
  const limit0 = setTimeout(() => unanswered.abort(), STREAM_READ_HEADERS_MS);
  const first = traceStreamRead(sessionId, "range", { start: startIndex, end: startIndex + limit });
  try {
    const read = await readStreamEventRange(token, sessionId, startIndex, limit, byteLimit,
      signal === undefined ? unanswered.signal : AbortSignal.any([signal, unanswered.signal]), onActivity,
      { ...first, responded(status) { clearTimeout(limit0); first.responded(status); } });
    first.finish({ events: read.events.length, bytes: read.bytes, complete: read.complete });
    return read;
  } catch (cause) {
    const lost = unanswered.signal.aborted && signal?.aborted !== true;
    first.fail(cause, lost ? unanswered.signal : signal);
    if (!lost) throw cause;
  } finally {
    clearTimeout(limit0);
  }
  const second = traceStreamRead(sessionId, "range", { start: startIndex, end: startIndex + limit });
  try {
    const read = await readStreamEventRange(token, sessionId, startIndex, limit, byteLimit, signal, onActivity, second);
    second.finish({ events: read.events.length, bytes: read.bytes, complete: read.complete });
    return read;
  } catch (cause) {
    second.fail(cause, signal);
    throw cause;
  }
}

async function readStreamEventRange(
  token: SessionToken,
  sessionId: string,
  startIndex: number,
  limit: number,
  byteLimit: number,
  signal: AbortSignal | undefined,
  onActivity: (() => void) | undefined,
  traced: StreamReadTrace
): Promise<{ readonly bytes: number; readonly complete: boolean; readonly events: MessageStreamEvent[] }> {
  const url = new URL(`/eve/v1/session/${encodeURIComponent(sessionId)}/stream`, window.location.origin);
  url.searchParams.set("startIndex", String(startIndex));
  // This is a snapshot read. Ask Eve to close at its durable tail as well as
  // cancelling our reader at the requested range; a proxy may outlive the tab.
  url.searchParams.set("includeTailIndex", "1");
  const stop = new AbortController();
  onActivity?.();
  const response = await fetchSessionStream(token, url, {
    cache: "no-store",
    signal: signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])
  }, tracedFetch(traced));
  traced.responded(response.status);
  onActivity?.();
  if (!response.ok) {
    stop.abort();
    throw new ClientError(response.status, await response.text(), response.headers);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    stop.abort();
    throw new Error("This chat returned no transcript stream.");
  }

  const events: MessageStreamEvent[] = [];
  const decoder = new TextDecoder();
  let bytes = 0;
  let line = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      onActivity?.();
      line += decoder.decode(chunk.value, { stream: true });
      for (;;) {
        const newline = line.indexOf("\n");
        if (newline === -1) break;
        const record = line.slice(0, newline).trim();
        line = line.slice(newline + 1);
        // Eve opens its NDJSON response with a separator newline.
        if (record.length === 0) continue;
        events.push(JSON.parse(record) as MessageStreamEvent);
        bytes += new TextEncoder().encode(record).byteLength;
        if (events.length >= limit) return { bytes, complete: true, events };
        if (bytes >= byteLimit) return { bytes, complete: false, events };
      }
    }
    line += decoder.decode();
    if (line.trim().length > 0) {
      events.push(JSON.parse(line) as MessageStreamEvent);
      bytes += new TextEncoder().encode(line.trim()).byteLength;
    }
    return { bytes, complete: true, events };
  } finally {
    // Returning from Eve's client iterator waits for the server's ten-second
    // idle close. This reader owns a bounded range, so aborting is both safe
    // and necessary to keep page reads proportional to actual transfer time.
    stop.abort();
    void reader.cancel().catch(() => undefined);
  }
}

function serializedEventBytes(event: MessageStreamEvent): number {
  return new TextEncoder().encode(JSON.stringify(event)).byteLength;
}

/**
 * Finds the newest settled turn in a stream tail. A normal turn has an explicit
 * terminal event. The final non-tool answer is also enough: it covers sessions
 * created before status reporting was detached, where the status database
 * write blocked Eve just before it could append `turn.completed`.
 *
 * A tail that ends on `session.failed` settles too, at whatever turn it died
 * in. A failed session is not resumed and never appends `turn.failed`, so its
 * open turn has no terminal event of its own and the row would stay on working
 * for good.
 */
export function settledRunFromEvents(
  events: readonly MessageStreamEvent[],
  minimumSequence: number
): SettledRunStatus | null {
  let settled: SettledRunStatus | null = null;
  let latestSequence = -1;
  // Required input a turn asked and nobody answered is a chat blocked on the
  // person, not work that finished: a turn that ends that way settles to
  // waiting. Requests and resolutions are bucketed per turn so an answer owed
  // to an older turn cannot make a clean one look blocked.
  const openRequests = new Map<number, Set<string>>();
  const startedTurns = new Set<number>();
  // Eve 0.69+ holds a turn on a person with turn.waiting and resumes the same
  // turn when they answer. The hold settles to waiting, as the turn ending with
  // its card open did before, until that turn shows activity again.
  let heldSequence: number | undefined;
  const requestIds = (list: unknown): string[] => Array.isArray(list)
    ? list.flatMap((entry) => {
        const requestId = (entry as { requestId?: unknown })?.requestId;
        return typeof requestId === "string" ? [requestId] : [];
      })
    : [];
  for (const event of events) {
    const observed = (event as { data?: { sequence?: unknown } }).data?.sequence;
    const observedSequence = typeof observed === "number" && Number.isSafeInteger(observed) ? observed : undefined;
    if (observedSequence !== undefined) {
      latestSequence = Math.max(latestSequence, observedSequence);
    }
    if (heldSequence !== undefined && observedSequence === heldSequence && event.type !== "turn.waiting"
      && event.type !== "input.requested" && event.type !== "approval.candidate" && event.type !== "authorization.required") {
      if (settled?.sequence === heldSequence && settled.status === "waiting") settled = null;
      heldSequence = undefined;
    }
    const data = (event as {
      data?: { requests?: unknown; resolutions?: unknown; requestId?: unknown };
    }).data;
    if (event.type === "input.requested" && observedSequence !== undefined) {
      const bucket = openRequests.get(observedSequence) ?? new Set<string>();
      for (const requestId of requestIds(data?.requests)) bucket.add(requestId);
      if (bucket.size > 0) openRequests.set(observedSequence, bucket);
      continue;
    }
    if ((event.type === "approval.candidate" || event.type === "authorization.required") && observedSequence !== undefined) {
      if (typeof data?.requestId !== "string") continue;
      const bucket = openRequests.get(observedSequence) ?? new Set<string>();
      bucket.add(data.requestId);
      openRequests.set(observedSequence, bucket);
      continue;
    }
    if (event.type === "input.resolved" || event.type === "approval.settled" || event.type === "authorization.completed") {
      const resolved = new Set([
        ...requestIds(data?.resolutions),
        ...(typeof data?.requestId === "string" ? [data.requestId] : [])
      ]);
      if (resolved.size === 0) continue;
      for (const bucket of openRequests.values()) {
        for (const requestId of resolved) bucket.delete(requestId);
      }
      continue;
    }
    if (event.type === "turn.started" && observedSequence !== undefined) {
      startedTurns.add(observedSequence);
      continue;
    }
    let next: SettledRunStatus | null = null;
    if (event.type === "turn.completed") {
      next = {
        sequence: event.data.sequence,
        status: (openRequests.get(event.data.sequence)?.size ?? 0) > 0 ? "waiting" : "done",
        turnStartObserved: startedTurns.has(event.data.sequence)
      };
    } else if (event.type === "turn.cancelled") {
      next = { sequence: event.data.sequence, status: "done", turnStartObserved: startedTurns.has(event.data.sequence) };
    } else if (event.type === "turn.failed") {
      next = { sequence: event.data.sequence, status: isMemberStopFailure(event) ? "done" : "failed", turnStartObserved: startedTurns.has(event.data.sequence) };
    } else if (event.type === "turn.waiting" && event.data.on === "input") {
      heldSequence = event.data.sequence;
      next = { sequence: event.data.sequence, status: "waiting", turnStartObserved: startedTurns.has(event.data.sequence) };
    } else if (
      minimumSequence < 0
      && (
        event.type === "result.completed"
        || (event.type === "message.completed" && event.data.finishReason !== "tool-calls")
      )
    ) {
      const sequence = event.data.sequence;
      next = { sequence, status: "done", turnStartObserved: startedTurns.has(sequence) };
    }
    if (next === null || next.sequence < minimumSequence) continue;
    if (settled === null || next.sequence >= settled.sequence) settled = next;
  }
  if (settled?.sequence === latestSequence) return settled;
  if (events.at(-1)?.type !== "session.failed") return null;
  if (latestSequence < 0 || latestSequence < minimumSequence) return null;
  return { sequence: latestSequence, status: "failed" };
}

const LOOKBACK_BLOCK_BYTE_LIMIT = TRANSCRIPT_PAGE_BYTE_BUDGET * 4;

/**
 * Scans the stream just before a page start for the input events of the turn
 * the page begins inside. A request or its answer is durable control state the
 * open turn still needs, but it sits before the page's first event whenever the
 * turn outgrew the byte budget. Runs when the boundary lookback did not: the
 * page's own events already settled the turn, so no other walk reads this
 * region. Shares the boundary lookback's total byte allowance and stops at the
 * turn's own start; what it collects goes ahead of the page, in stream order,
 * so the cards and their answers replay as if the page had been wider.
 */
async function recoverEarlierInputEvents(
  token: SessionToken,
  sessionId: string,
  beforeIndex: number,
  turnId: string,
  signal?: AbortSignal,
  onActivity?: () => void,
  savedCoverage?: () => boolean
): Promise<MessageStreamEvent[]> {
  const recovered: MessageStreamEvent[] = [];
  let remaining = LOOKBACK_BLOCK_BYTE_LIMIT;
  let end = beforeIndex;
  let averageBytes = 0;
  let maxEvents = TRANSCRIPT_BLOCK_EVENTS;
  while (end > 0 && remaining > 0) {
    // A concurrent authorized history read can supply this stopped turn's
    // exact cards and answers after the lookback has already started.
    if (savedCoverage?.()) break;
    const allowance = Math.min(LOOKBACK_BLOCK_BYTE_LIMIT, remaining);
    const start = Math.max(0, end - blockEvents(allowance, averageBytes, maxEvents));
    const read = await readStreamEvents(token, sessionId, start, end - start, remaining, signal, onActivity);
    if (read.events.length === 0) break;
    averageBytes = Math.ceil(read.events.reduce((total, event) => total + serializedEventBytes(event), 0) / read.events.length);
    maxEvents = startsInsideStreamedStep(read.events) ? STREAMED_STEP_BLOCK_EVENTS : TRANSCRIPT_BLOCK_EVENTS;
    // Same hole rule as the page: a range stopped early is missing the events
    // nearest the page, so shrink the window it asks for and try again.
    if (!read.complete) continue;
    remaining -= read.bytes;
    let reachedTurnStart = false;
    const blockInput: MessageStreamEvent[] = [];
    for (const event of read.events) {
      if (eventTurn(event).turnId !== turnId) continue;
      if (event.type === "turn.started") reachedTurnStart = true;
      if (event.type === "input.requested" || event.type === "input.resolved") blockInput.push(event);
    }
    recovered.unshift(...blockInput);
    end = start;
    if (reachedTurnStart) break;
  }
  return recovered;
}

/**
 * Scans the stream just before a page start to find the nearest boundary for
 * the turn the page begins inside. A redelivery appends leftovers after the
 * turn is already over, and a page cut inside those leftovers would otherwise
 * follow that settled turn as live. Streamed and tool-call suffixes supply a
 * total byte allowance: if it is exhausted, return unknown and let the existing
 * live-follow recovery resolve the turn. Other callers retain their boundary
 * search across older pages. Every individual range also has a byte limit.
 *
 * `collectInputs` gathers the turn's `input.requested` and `input.resolved`
 * events while the walk passes over them, in stream order: parked cards and
 * their answers are control state the page's first event can come after, and
 * the walk reads that region anyway. Collecting lets the walk cross terminal
 * markers, so a caller that collects must cap `byteBudget`: without it the
 * walk can reach back to `turn.started` through a turn of any length.
 */
async function earlierBoundary(
  token: SessionToken,
  sessionId: string,
  beforeIndex: number,
  turnId: string,
  signal?: AbortSignal,
  onActivity?: () => void,
  byteBudget = Infinity,
  collectInputs?: MessageStreamEvent[]
): Promise<"live" | "done" | "failed" | null> {
  let remaining = byteBudget;
  let end = beforeIndex;
  let average = 0;
  let seenStart = false;
  let settledBoundary: "done" | "failed" | null = null;
  // The target turn's own settle, recorded while the walk is still inside
  // it: boundaries crossed after `seenStart` belong to older turns.
  let targetBoundary: "done" | "failed" | null = null;
  let maxBlockEvents = TRANSCRIPT_BLOCK_EVENTS;
  let widerRangesAllowed = true;
  // Walking back through a turn eve held on a person (0.69+): an answer later
  // in the stream resumed it, and text before the hold is not its reply.
  let answeredLater = false;
  let passedHold = false;
  while (end > 0 && remaining > 0) {
    const allowance = Math.min(LOOKBACK_BLOCK_BYTE_LIMIT, remaining);
    const limit = blockEvents(allowance, average, maxBlockEvents);
    const start = Math.max(0, end - limit);
    const block: MessageStreamEvent[] = [];
    let chunkStart = start;
    let retryRange = false;
    while (chunkStart < end && remaining > 0) {
      const chunkBytes = Math.min(LOOKBACK_BLOCK_BYTE_LIMIT, remaining);
      const chunkLimit = Math.min(end - chunkStart, Math.max(1, blockEvents(chunkBytes, average, maxBlockEvents)));
      const read = await readStreamEvents(
        token,
        sessionId,
        chunkStart,
        chunkLimit,
        chunkBytes,
        signal,
        onActivity
      );
      if ((!read.complete || read.events.length < chunkLimit) && chunkLimit > TRANSCRIPT_BLOCK_EVENTS && block.length === 0) {
        // An oversized event or short stream can hide a nearer terminal.
        // Retry from this same end using conservative ranges for the rest of
        // the walk. At most one speculative range is discarded per scan.
        maxBlockEvents = TRANSCRIPT_BLOCK_EVENTS;
        widerRangesAllowed = false;
        retryRange = true;
        break;
      }
      if (read.events.length === 0) break;
      block.push(...read.events);
      remaining -= read.bytes;
      chunkStart += read.events.length;
      average = read.events.reduce((total, event) => total + serializedEventBytes(event), 0) / read.events.length;
      if (read.complete && read.events.length < chunkLimit) break;
    }
    if (retryRange) continue;
    if (widerRangesAllowed) maxBlockEvents = startsInsideStreamedStep(block) ? STREAMED_STEP_BLOCK_EVENTS : TRANSCRIPT_BLOCK_EVENTS;
    // A hole or empty read ends the contiguous walk, but a settle of the
    // target turn already found nearer the page still holds: events beyond
    // the gap are earlier and cannot unsettle it.
    if (block.length === 0 || chunkStart < end) {
      return collectInputs === undefined ? null : targetBoundary;
    }
    average = block.reduce((total, event) => total + serializedEventBytes(event), 0) / block.length;
    for (let index = block.length - 1; index >= 0; index -= 1) {
      const event = block[index]!;
      const et = eventTurn(event);
      if (et.turnId === turnId) {
        if (
          collectInputs !== undefined
          && (event.type === "input.requested" || event.type === "input.resolved")
        ) collectInputs.unshift(event);
        if (event.type === "input.resolved") answeredLater = true;
        if (event.type === "turn.waiting" && event.data.on === "input") {
          passedHold = true;
          if (answeredLater) continue;
          // An unanswered hold is the turn's rest point, as turn.completed
          // with its card open was before eve held turns.
          if (collectInputs === undefined) return "done";
          if (targetBoundary === null) targetBoundary = "done";
          continue;
        }
        if (event.type === "turn.started") {
          if (collectInputs !== undefined && targetBoundary !== null) return targetBoundary;
          if (settledBoundary !== null) return settledBoundary;
          seenStart = true;
          continue;
        }
        if (isTurnTerminal(event)) {
          const boundary = event.type === "turn.failed" && !isMemberStopFailure(event) ? "failed" : "done";
          // Collecting the turn's input events means walking past the
          // terminal marker: redelivery leftovers sit after it while the
          // question and answer events sit before it.
          if (collectInputs === undefined) return boundary;
          if (targetBoundary === null) targetBoundary = boundary;
          continue;
        }
        if (event.type === "result.completed" || (event.type === "message.completed" && event.data.finishReason !== "tool-calls" && !passedHold)) {
          if (collectInputs === undefined) return "done";
          if (targetBoundary === null) targetBoundary = "done";
          continue;
        }
        continue;
      }
      if (event.type === "session.waiting" || event.type === "session.completed") {
        if (seenStart) {
          if (settledBoundary === null) settledBoundary = "done";
          continue;
        }
        // Input collection has to cross this settle boundary to reach the
        // question and answer events earlier in the turn.
        if (collectInputs === undefined) return "done";
        if (targetBoundary === null) targetBoundary = "done";
        continue;
      }
      if (event.type === "session.failed") {
        if (seenStart) {
          if (settledBoundary === null) settledBoundary = "failed";
          continue;
        }
        if (collectInputs === undefined) return "failed";
        if (targetBoundary === null) targetBoundary = "failed";
        continue;
      }
    }
    end = start;
  }
  return end === 0 && seenStart ? "live" : collectInputs !== undefined ? targetBoundary : null;
}

/** Checks a short durable tail, continuing an older bounded search when needed. */
export async function readSettledRunStatus(
  sessionId: string,
  minimumSequence: number,
  token: SessionToken,
  options: SettledRunReadOptions = {}
): Promise<SettledRunStatus | null> {
  // Even a 32-event tail can contain hundreds of kilobytes of cumulative
  // answer text. Give the bounded read time to reach its terminal boundary.
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const tail = await readStreamTail(token, sessionId, STATUS_TAIL_EVENTS, signal);
  const { events } = tail;
  let settled = settledRunFromEvents(events, minimumSequence);
  if (settled === null) {
    settled = await recoverEarlierRunStatus(sessionId, minimumSequence, token, tail, signal, options);
    if (settled === null) return null;
  }
  // A tail that never saw this turn start can have missed the card it ended
  // on: confirm a done settle against the stored turn before reporting it. An
  // inconclusive read (rebuilding page, turn not yet stored) is not evidence
  // either way, so no verdict is reported this round rather than a settle
  // that could downgrade a genuinely blocked chat to done.
  if (settled.status === "done" && settled.turnStartObserved !== true) {
    const awaitingInput = await chatTurnAwaitingInput(sessionId, settled.sequence);
    if (awaitingInput === undefined) return null;
    if (awaitingInput) settled = { ...settled, status: "waiting" };
  }
  if (!options.requireSessionBoundary) {
    options.recovery?.delete(sessionId);
    return settled;
  }

  // `turn.completed` is written just before `session.waiting`. Replaying in
  // that gap would see no waiting boundary and incorrectly retire a session
  // Eve is still finishing, so only the later durable boundary releases it.
  let latestSequence = -1;
  for (const event of events) {
    const observed = (event as { data?: { sequence?: unknown } }).data?.sequence;
    if (typeof observed === "number" && Number.isSafeInteger(observed)) {
      latestSequence = Math.max(latestSequence, observed);
    }
    if (latestSequence >= settled.sequence && isSessionBoundary(event)) {
      options.recovery?.delete(sessionId);
      return {
        ...settled,
        boundaryEvents: [
          ...events.filter((candidate) => isTurnTerminal(candidate) && candidate.data.sequence === settled.sequence),
          event
        ]
      };
    }
  }
  return recoverEarlierRunStatus(sessionId, minimumSequence, token, tail, signal, options);
}

/**
 * A redelivery can bury a terminal event arbitrarily far behind the tail.
 * Each probe walks one bounded page further back, retaining no transcript.
 * A fresh tail on every probe fences the search to the newest observed turn.
 */
async function recoverEarlierRunStatus(
  sessionId: string,
  minimumSequence: number,
  token: SessionToken,
  tail: NativeStatusRead,
  signal: AbortSignal,
  options: SettledRunReadOptions
): Promise<SettledRunStatus | null> {
  const latest = tail.latestTurn ?? tail.events.map(eventTurn).reduce<ReturnType<typeof eventTurn> | undefined>((newest, turn) => {
    if (turn.turnId === undefined || turn.sequence === undefined) return newest;
    return turn.sequence >= (newest?.sequence ?? -1) ? turn : newest;
  }, undefined);
  if (latest?.turnId === undefined || latest.sequence === undefined || latest.sequence < minimumSequence) return null;
  let search = options.recovery?.get(sessionId);
  const tailIndex = tail.cursor;
  const growing = search !== undefined && search.turnId === latest.turnId && search.sequence === latest.sequence
    && tailIndex > search.tailIndex;
  const growingProbes = growing ? search!.growingProbes ?? 0 : 0;
  if (search === undefined || search.turnId !== latest.turnId || search.sequence !== latest.sequence
    || tail.startIndex > search.tailIndex || tailIndex < search.tailIndex) {
    // If the new tail does not overlap our previous read, a new turn could
    // have started in that gap. Restart there rather than trust older proof.
    search = { turnId: latest.turnId, sequence: latest.sequence, beforeIndex: tail.startIndex, tailIndex, averageBytes: 0 };
    options.recovery?.set(sessionId, search);
  }
  search.tailIndex = tailIndex;
  search.growingProbes = growingProbes;
  const result = (): SettledRunStatus | null => {
    if (search.boundary?.type === "session.failed" && search.failedTurnStart !== undefined
      && streamBefore(search.failedTurnStart.index, search.boundaryIndex)) {
      return { sequence: search.sequence, status: "failed", boundaryEvents: [search.failedTurnStart.event, search.boundary] };
    }
    const terminal = search.terminal;
    if (terminal === undefined) return null;
    const laterBoundary = streamBefore(search.terminalIndex, search.boundaryIndex);
    if (options.requireSessionBoundary && !laterBoundary) return null;
    return {
      sequence: search.sequence,
      status: terminal.type === "turn.failed" && !isMemberStopFailure(terminal) ? "failed" : "done",
      boundaryEvents: [terminal, ...(laterBoundary && search.boundary !== undefined ? [search.boundary] : [])]
    };
  };
  const inspect = (events: readonly MessageStreamEvent[], startIndex: number): SettledRunStatus | null => {
    for (let at = events.length - 1; at >= 0; at -= 1) {
      const event = events[at]!;
      const turn = eventTurn(event);
      if (isSessionBoundary(event)) {
        search.boundary = event;
        search.boundaryIndex = streamOrder(event, startIndex + at);
      }
      if (turn.turnId !== undefined && (turn.turnId !== search.turnId || turn.sequence !== search.sequence)) {
        // Older history ends the search without disqualifying this turn's
        // terminal, including one that arrives on a later probe. Only a
        // different turn at this sequence or later supersedes that proof.
        search.beforeIndex = 0;
        if ((turn.sequence ?? Infinity) >= search.sequence) {
          search.competingTurn = true;
        }
        return null;
      }
      // A driver failure can close the session without a turn.failed event.
      // Find this turn's start before that failure so an older failed turn
      // cannot settle a different turn whose start followed it.
      if (event.type === "turn.started" && search.boundary?.type === "session.failed"
        && streamBefore(streamOrder(event, startIndex + at), search.boundaryIndex)) {
        search.failedTurnStart = { event, index: streamOrder(event, startIndex + at) };
      }
      if (isTurnTerminal(event)) {
        search.terminal = event;
        search.terminalIndex = streamOrder(event, startIndex + at);
      }
      const found = result();
      if (found !== null) return found;
    }
    return null;
  };
  const inTail = inspect(tail.events, tail.startIndex) ?? result();
  if (inTail !== null) return inTail;
  // A turn whose terminal is already known has stopped writing its own events.
  if (growing && search.terminal === undefined && growingProbes < GROWING_PROBES_BEFORE_WALK) {
    search.growingProbes = growingProbes + 1;
    return null;
  }
  search.growingProbes = 0;
  let remaining = LOOKBACK_BLOCK_BYTE_LIMIT;
  while (search.beforeIndex > 0 && remaining > 0) {
    const end = search.beforeIndex;
    const start = Math.max(0, end - blockEvents(remaining, search.averageBytes));
    let read: NativeStatusRead;
    try {
      read = await readNativeStatusRange(token, sessionId, start, end - start, remaining, signal);
    } catch (cause) {
      // The live tail was readable. Exhausting the older-history time budget
      // is inconclusive, not a lost connection; resume its search next probe.
      if (signal.aborted && options.signal?.aborted !== true) return null;
      throw cause;
    }
    remaining -= read.bytes;
    if (read.cursor === start) break;
    search.averageBytes = read.bytes / (read.cursor - start);
    // Only advance over a complete range. Otherwise its newer unread events
    // could contain the start of a different turn or its real boundary.
    if (!read.complete) continue;
    if (read.cursor !== end) throw new Error("This chat ended its status stream before the requested cursor.");
    const found = inspect(read.events, start);
    search.beforeIndex = Math.min(search.beforeIndex, start);
    if (found !== null) return found;
  }
  const terminal = search.terminal;
  if (
    options.requireSessionBoundary === true
    && search.competingTurn !== true
    && terminal !== undefined
    && !streamBefore(search.terminalIndex, search.boundaryIndex)
  ) {
    search.missingBoundaryProbes = (search.missingBoundaryProbes ?? 0) + 1;
    if (search.missingBoundaryProbes >= MISSING_BOUNDARY_PROBES) {
      const status = terminal.type === "turn.failed" && !isMemberStopFailure(terminal) ? "failed" : "done";
      if (search.missingBoundaryProbes === MISSING_BOUNDARY_PROBES) {
        consoleReplay.captureSessionBoundaryRecovery({
          sessionId, turnId: search.turnId, sequence: search.sequence, probes: search.missingBoundaryProbes,
          status, terminalType: terminal.type,
          terminalEventId: terminal.meta?.id, terminalIndex: search.terminalIndex?.[0] ?? -1, tailIndex: tailIndex - 1
        });
      }
      return {
        sequence: search.sequence,
        status,
        boundaryEvents: [terminal, {
          type: "session.waiting",
          // The boundary the park already reached but never wrote; the
          // session id stands in for the continuation token exactly as a
          // real boundary reports it for an ID-only session.
          data: { continuationToken: sessionId, wait: "next-user-message" },
          meta: { at: new Date().toISOString(), id: `missing-boundary:${search.turnId}:${search.sequence}` }
        } as MessageStreamEvent]
      };
    }
  }
  return null;
}

/**
 * Carries recovered durable boundaries into the next replay: the terminal
 * and the boundary that followed it, or the waiting state a boundary-missing
 * settle synthesized because the runtime never wrote one.
 */
export function withRecoveredRunBoundary(hydration: ChatHydration, settled: SettledRunStatus): ChatHydration {
  if (settled.boundaryEvents === undefined) return hydration;
  const priorCount = hydration.priorCount ?? 0;
  if (hydration.events.slice(priorCount).some((event) => (eventTurn(event).sequence ?? -1) > settled.sequence)) return hydration;
  return {
    ...hydration,
    events: [
      ...hydration.events.slice(0, priorCount),
      ...settled.boundaryEvents,
      ...hydration.events.slice(priorCount)
    ]
  };
}

/**
 * Reads one tail-relative snapshot through the durable tail Eve reports in the
 * response headers. The regular client stream follows after that tail, which
 * made every status check wait for its timeout and abandon a live server read.
 */
async function readStreamTail(
  token: SessionToken,
  sessionId: string,
  limit: number,
  signal: AbortSignal,
  snapshotByteLimit?: number
): Promise<NativeStatusRead> {
  return readNativeStatusRange(token, sessionId, -limit, limit, snapshotByteLimit ?? Infinity, signal);
}

interface NativeStatusRead {
  readonly events: MessageStreamEvent[];
  readonly nativeEvents: readonly SessionStreamEvent[];
  readonly startIndex: number;
  readonly cursor: number;
  readonly bytes: number;
  readonly complete: boolean;
  readonly latestTurn?: { readonly turnId: string; readonly sequence: number };
}

async function readNativeStatusRange(
  token: SessionToken, sessionId: string, from: number, limit: number, byteLimit: number, signal: AbortSignal
): Promise<NativeStatusRead> {
  const url = new URL(`/eve/v1/session/${encodeURIComponent(sessionId)}/stream`, window.location.origin);
  url.searchParams.set("startIndex", String(from));
  url.searchParams.set("includeTailIndex", "1");
  url.searchParams.set("follow", "false");
  const stop = new AbortController();
  const readSignal = AbortSignal.any([signal, stop.signal]);
  const response = await fetchSessionStream(token, url, {
    cache: "no-store",
    signal: readSignal
  });
  if (!response.ok) {
    const body = await response.text();
    stop.abort();
    throw new ClientError(response.status, body, response.headers);
  }
  const tail = response.headers.get("x-eve-stream-tail-index");
  if (tail === null || !/^-?\d+$/.test(tail) || Number(tail) < -1) {
    stop.abort();
    void response.body?.cancel().catch(() => undefined);
    throw new Error("This chat cannot report its status cursor.");
  }
  const startIndex = from < 0 ? Math.max(0, Number(tail) + 1 + from) : from;
  const end = Math.min(startIndex + limit, Number(tail) + 1);
  if (response.body === null) {
    stop.abort();
    throw new Error("This chat returned no status stream.");
  }

  const reader = createEventReader();
  const native: SessionStreamEvent[] = [];
  let cursor = startIndex;
  let bytes = 0;
  let transferred = 0;
  const result = (): NativeStatusRead => {
    const state = conversationOf(native);
    let latestTurn: NativeStatusRead["latestTurn"];
    for (const event of native) {
      const data = event.data as { readonly turnId?: string; readonly owner?: { readonly turnId?: string } };
      const turnId = event.scope?.turnId ?? data.turnId ?? data.owner?.turnId;
      const sequence = turnSequenceOf(turnId);
      if (turnId !== undefined && sequence !== undefined && sequence >= (latestTurn?.sequence ?? -1)) latestTurn = {turnId, sequence};
    }
    return {events: native.flatMap(event => nativeChatEvents(state, event, sessionId)), nativeEvents: native, startIndex, cursor,
      bytes, complete: cursor >= end, latestTurn};
  };
  try {
    if (cursor >= end) return result();
    for await (const record of readNdjsonStream(response.body, {signal: readSignal, onBytes: size => {
      transferred += size;
      if (transferred > 32 * 1024 * 1024) throw new RangeError("Session stream exceeded its body byte limit.");
    }})) {
      if (record.kind === "invalid") throw new SyntaxError("Invalid session stream record.");
      if (record.kind === "transport") {
        if (record.record.$eve === "position") cursor = Math.max(cursor, Math.min(end, record.record.next));
      } else if (record.kind !== "unknown-transport") {
        const size = new TextEncoder().encode(JSON.stringify(record.line)).byteLength;
        if (cursor > startIndex && bytes + size > byteLimit) return result();
        native.push(...reader.read(record.line, cursor));
        cursor++;
        bytes += size;
      }
      if (cursor >= end || bytes >= byteLimit) return result();
    }
    readSignal.throwIfAborted();
    throw new DOMException("This chat ended its status stream before the reported cursor.", "TimeoutError");
  } finally {
    stop.abort();
    void response.body.cancel().catch(() => undefined);
  }
}

/**
 * Where a replayed prefix leaves the chat: the cursor after its last event,
 * plus the boundary it is sitting at. Waiting means eve will take another
 * message now, closed means the session ended, and a prefix that reached
 * neither is mid-turn: it is followed, and given the state its own boundary
 * settles on.
 */
export function replayCursor(sessionId: string, events: readonly MessageStreamEvent[]): ChatSessionState {
  const boundary = boundaryAt(events);
  if (boundary === "waiting") return { sessionId, streamIndex: events.length, waiting: true };
  if (boundary === "closed") return { closed: true, sessionId, streamIndex: events.length };
  return { sessionId, streamIndex: events.length };
}

/**
 * The boundary a prefix is sitting at, read from the end rather than from the
 * last event alone. A step that is delivered twice
 * (the queue redelivers its message, and the runtime re-executes the steps that
 * message owns) appends the second run's leftovers after the boundary the first
 * run already reached, so a waiting session's stream can end on a `step.completed`
 * of a turn that is over. Reading only the final event calls that session dead,
 * and the chat then rolls itself over onto a fresh session, telling the person
 * their conversation ended when eve is still holding it.
 *
 * Anything that opens work again still ends the walk: a later `turn.started`
 * or accepted `input.resolved` means mid-turn, and a session that failed or
 * completed takes no more messages.
 */
function boundaryAt(events: readonly MessageStreamEvent[]): "closed" | "open" | "waiting" {
  const terminals = new Map<string, number>();
  let activeTurnKey: string | undefined;
  for (let at = 0; at < events.length; at += 1) {
    const event = events[at]!;
    if (event.type === "turn.started" || event.type === "input.resolved") {
      activeTurnKey = `${event.data.turnId}:${event.data.sequence}`;
    }
    if (event.type === "session.failed" && activeTurnKey !== undefined && !terminals.has(activeTurnKey)) {
      terminals.set(activeTurnKey, at);
    }
    if (!isTurnTerminal(event)) continue;
    const key = `${event.data.turnId}:${event.data.sequence}`;
    if (!terminals.has(key)) terminals.set(key, at);
  }
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event === undefined) continue;
    if (event.type === "session.waiting") return "waiting";
    // Eve 0.69+ holds a turn on a person instead of ending it.
    if (event.type === "turn.waiting" && event.data.on === "input") return "waiting";
    if (event.type === "session.failed" || event.type === "session.completed") return "closed";
    // A turn that opened after the last boundary is still being run, and a
    // running session is very much alive.
    if (event.type === "turn.started"
      && (terminals.get(`${event.data.turnId}:${event.data.sequence}`) ?? Infinity) < at) continue;
    if (event.type === "turn.started" || event.type === "input.resolved") return "open";
  }
  return "open";
}

/**
 * How many live suffix cursors are kept for quick chat switching.
 */
const REPLAY_CACHE_SIZE = 8;

/** A settled index can supersede the unfinished prefix cached before leaving. */
export function reopeningChatHydration(
  cached: ChatHydration | undefined,
  status: ConversationStatus | undefined,
  sequence: number | undefined
): ChatHydration | undefined {
  if (cached === undefined || (status !== "done" && status !== "stopped") || sequence === undefined) return cached;
  const turnId = hydrationLiveTurnId(cached);
  if (turnId === undefined) return cached;
  const cachedSequence = runningTurnSequence(cached.events, turnId);
  return cachedSequence !== undefined && cachedSequence <= sequence ? undefined : cached;
}

/** Concurrent paging and live refreshes advance opposite ends of one replay. */
export function mergeChatReplayHydration(current: ChatHydration | null | undefined, next: ChatHydration): ChatHydration {
  if (current === null || current === undefined || current.session.sessionId === undefined
    || current.session.sessionId !== next.session.sessionId) return next;
  const latest = current.session.streamIndex > next.session.streamIndex
    || current.session.streamIndex === next.session.streamIndex && current.events.length > next.events.length ? current : next;
  if (current.beforeIndex === undefined || next.beforeIndex === undefined) return latest;
  const prefix = current.beforeIndex < next.beforeIndex ? current : next;
  if (prefix === latest) return latest;
  return { ...latest, beforeIndex: prefix.beforeIndex, recoveredInputCount: prefix.recoveredInputCount,
    events: appendChatReplayEvents(prefix.events, latest.events) };
}

/** Keeps a replayed chat for reopening, evicting the least recently opened. */
export function rememberReplay(
  cache: Map<string, ChatHydration>,
  sessionId: string,
  hydration: ChatHydration
): ChatHydration {
  const next = mergeChatReplayHydration(cache.get(sessionId), hydration);
  cache.delete(sessionId);
  cache.set(sessionId, next);
  for (const stale of [...cache.keys()].slice(0, Math.max(0, cache.size - REPLAY_CACHE_SIZE))) {
    cache.delete(stale);
  }
  return next;
}

/**
 * Whether eve can be asked for another turn on this session. A session is
 * addressed by its id for as long as it lives, so what retires a chat is its
 * stream saying the session ended, not the mere absence of a waiting boundary:
 * a turn still running, or a followed stream that stopped on a boundary an
 * earlier delivery of the same turn left behind, is a live session. Eve is the
 * authority on the rest, and answers a send it cannot take with
 * `session_not_active`, which {@link unresumableDelivery} rolls the chat over
 * on.
 */
export function continuable(session: ChatSessionState): boolean {
  return session.sessionId === undefined || session.closed !== true;
}

/**
 * The state of the session a live chat is bound to. Eve's own cursor pins the
 * session id and where its stream is, and the boundary its events reached is
 * what says whether the session still takes messages, so the two are read
 * together rather than eve carrying a token for it.
 *
 * `events` are the ones the live hook has streamed itself, not the replayed
 * transcript: until it has streamed a turn, the boundary the replay reached is
 * still the current one, and a chat looking at an older transcript page holds
 * events from long before it.
 */
export function liveSessionState(
  session: ClientSessionState | undefined,
  replayed: ChatSessionState,
  events: readonly MessageStreamEvent[]
): ChatSessionState {
  if (session === undefined) return { streamIndex: 0 };
  if (events.length === 0) return { ...replayed, ...session };
  const boundary = boundaryAt(events);
  if (boundary === "waiting") return { ...session, waiting: true };
  if (boundary === "closed") return { ...session, closed: true };
  return { ...session };
}

/**
 * Whether a send failed inside the runtime rather than because of anything in
 * the message. eve answers a channel handler throw with a 500 whose body is
 * `{"error":"Channel handler failed."}`, and a session whose persisted run
 * state can no longer be replayed (a truncated workflow value, for instance)
 * throws that way on every resume: the same send fails the same way for good.
 * A chat whose delivery fails like this rolls over instead of refusing every
 * further message, while a 4xx (auth, validation) stays this send's problem.
 * The one exception is eve's own 409 `session_not_active`, which says the
 * session itself is over: the message is fine and belongs in a fresh one.
 */
export function unresumableDelivery(cause: unknown): boolean {
  if (cause instanceof SessionNotActiveError) return true;
  if (cause instanceof ClientError && cause.status === 409) return true;
  return cause instanceof ClientError && cause.status >= 500;
}

/**
 * The session is alive but has not opened its inbox yet: eve's send route
 * answers `session_not_ready` until the workflow registers its inbox hook. A
 * retryable refusal, never the dead session `session_not_active` reports, so
 * it must not roll a chat over.
 */
export function sessionNotReady(cause: unknown): boolean {
  if (cause instanceof SessionNotActiveError) return cause.retryable;
  return cause instanceof ClientError && cause.status === 409 && cause.code === "session_not_ready";
}

/**
 * A steer eve refused before the message went out: the session had not opened
 * its inbox yet, or the active turn ended before the follow-up could reach it.
 * Both prove the send never happened, so the console can keep the message for
 * another attempt without risking a duplicate.
 */
export function undeliveredSteer(cause: unknown): boolean {
  if (sessionNotReady(cause)) return true;
  return cause instanceof Error && cause.message.includes("before the follow-up could be sent");
}

/** A chat copied from a published one is filed under an id eve never issued, so it has no session to replay. */
export function isChatCopySessionId(sessionId: string): boolean {
  return sessionId.startsWith("copy_");
}

/**
 * Rolls a dead chat over so it keeps taking messages. The transcript replayed
 * so far stands as prior events, the session slot is emptied the way a new
 * draft's is, and the next message therefore creates a fresh session rather
 * than being sent to one eve has dropped.
 */
export function continuationHydration(sessionId: string, events: readonly MessageStreamEvent[]): ChatHydration {
  return {
    events: events.map((event) => namespaceSessionEvent(sessionId, event)),
    session: { streamIndex: 0 },
    priorCount: events.length,
    continuedFrom: sessionId
  };
}

/** Replaces the dead session's cached send context with its complete rollover transcript. */
export function rememberContinuationHydration(
  cache: Map<string, ChatHydration>,
  sessionId: string,
  events: readonly MessageStreamEvent[]
): ChatHydration {
  const hydration = continuationHydration(sessionId, events);
  rememberReplay(cache, sessionId, hydration);
  return hydration;
}

/**
 * What keeps a session's ids its own once its events share a transcript with
 * another session's. eve numbers turns per session (`turn_1`, `turn_2`, ...),
 * so a rolled-over chat replays two sessions whose turn ids collide, and the
 * message reducer would overwrite the old conversation with the new one.
 */
const SESSION_NAMESPACE = "/";

/** Ids qualified once stay qualified: a rollover's rollover must not stack prefixes. */
function qualified(sessionId: string, id: string): string {
  return id.includes(SESSION_NAMESPACE) ? id : `${sessionId}${SESSION_NAMESPACE}${id}`;
}

/**
 * Qualifies one retired session's event ids with the session they belong to, so
 * its turns, tool calls and input requests stay distinct from the live
 * session's in the one transcript they now share. Renders only: the live
 * session's own events are never rewritten, so everything sent back to eve
 * still carries the ids eve minted.
 */
export function namespaceSessionEvent(sessionId: string, event: MessageStreamEvent): MessageStreamEvent {
  const rewritten = withQualifiedTurnId(sessionId, event);
  if (rewritten.type === "actions.requested") {
    return {
      ...rewritten,
      data: {
        ...rewritten.data,
        actions: rewritten.data.actions.map((action) => ({ ...action, callId: qualified(sessionId, action.callId) }))
      }
    };
  }
  if (rewritten.type === "action.input.appended") {
    return {
      ...rewritten,
      data: { ...rewritten.data, callId: qualified(sessionId, rewritten.data.callId) }
    };
  }
  if (rewritten.type === "input.requested") {
    return {
      ...rewritten,
      data: {
        ...rewritten.data,
        requests: rewritten.data.requests.map((request) => ({
          ...request,
          requestId: qualified(sessionId, request.requestId),
          ...(request.action === undefined ? {} : { action: { ...request.action, callId: qualified(sessionId, request.action.callId) } })
        }))
      }
    };
  }
  if (rewritten.type === "action.result") {
    return {
      ...rewritten,
      data: {
        ...rewritten.data,
        result: { ...rewritten.data.result, callId: qualified(sessionId, rewritten.data.result.callId) }
      }
    };
  }
  if (rewritten.type === "action.partial") {
    return {
      ...rewritten,
      data: {
        ...rewritten.data,
        result: { ...rewritten.data.result, callId: qualified(sessionId, rewritten.data.result.callId) }
      }
    };
  }
  return rewritten;
}

/** Most events carry their turn in the same place, so one rewrite covers them all. */
function withQualifiedTurnId(sessionId: string, event: MessageStreamEvent): MessageStreamEvent {
  const data: unknown = (event as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return event;
  const turnId = (data as { turnId?: unknown }).turnId;
  if (typeof turnId !== "string") return event;
  return { ...event, data: { ...data, turnId: qualified(sessionId, turnId) } } as MessageStreamEvent;
}

/**
 * How much of the dead session's conversation the fresh one is told. Client
 * context is rendered to the model as-is, so an unbounded transcript would
 * spend the new session's whole context window re-reading the old one.
 */
const CONTINUATION_CONTEXT_LIMIT = 16_000;

/**
 * What the fresh session is told about the conversation it continues. The dead
 * session's transcript is durable and rendered in the chat, but the new
 * session's model has never seen it, so the first message carries it as
 * ephemeral client context: rendered to the model for that turn, never
 * persisted as the new session's history.
 */
export function continuationContext(messages: readonly EveMessage[]): string | undefined {
  const transcript = continuationTranscript(messages).slice(-CONTINUATION_CONTEXT_LIMIT);
  if (transcript.length === 0) return undefined;
  const limited = messages.some(message => "contextTruncatedBefore" in message && message.contextTruncatedBefore === true)
    ? " This is a bounded recent snapshot; earlier saved messages are omitted. Do not infer their contents." : "";
  return `This chat continues an earlier conversation whose session ended before it could take another message.${limited} The transcript so far:\n\n${transcript}`;
}

/** Older rows cannot change the model's bounded context once this suffix is present. */
export function continuationContextWindowReady(messages: readonly EveMessage[]): boolean {
  return continuationTranscript(messages).length >= CONTINUATION_CONTEXT_LIMIT;
}

export interface ContinuationMessage extends EveMessage {
  readonly contextSourceId: string;
  /** Recorded source time, used to interleave replies delivered outside Eve. */
  readonly contextAt: number | null;
  /** Earlier native events fell outside this snapshot's raw-read budget. */
  readonly contextTruncatedBefore?: true;
}

/** Reads the model's bounded suffix without waiting for derived display history.
 * The caller supplies the authorized chat's lineage, oldest source first.
 * Every source still passes through Eve's authenticated stream transport.
 */
export async function loadContinuationContext(
  sourceSessionIds: readonly string[], token: SessionToken, signal: AbortSignal
): Promise<readonly ContinuationMessage[]> {
  const messages: ContinuationMessage[] = [];
  let remainingBytes = 256 * 1024;
  let remainingEvents = 128;
  for (const sourceId of [...new Set(sourceSessionIds)].reverse()) {
    let windowEvents = remainingEvents;
    let reducedWindow = false;
    for (;;) {
      signal.throwIfAborted();
      const block = await recoverChatRead(
        () => readStreamTail(token, sourceId, windowEvents, signal, remainingBytes), signal
      );
      signal.throwIfAborted();
      // A byte-limited range is retried at a smaller size; neither it nor an
      // early EOF can establish a contiguous suffix through the captured tail.
      if (!block.complete || block.bytes > remainingBytes) {
        if (windowEvents === 1) throw new Error("Recent conversation context exceeds its snapshot byte budget");
        windowEvents = Math.max(1, Math.floor(windowEvents / 2));
        reducedWindow = true;
        continue;
      }
      remainingBytes -= block.bytes;
      remainingEvents -= block.cursor - block.startIndex;
      const events = block.events.map(event => namespaceSessionEvent(sourceId, event));
      const projected = projectContinuationText(sourceId, events);
      const recent = projected.length === 0 ? unanchoredContinuationText(sourceId, block.nativeEvents) : projected;
      const candidate = [...recent, ...messages];
      if (continuationContextWindowReady(candidate)) return candidate;
      if (reducedWindow || block.startIndex > 0 || remainingBytes <= 0 || remainingEvents <= 0) {
        if (candidate.length === 0) throw new Error("Recent conversation context has no complete messages");
        return candidate.map((message, index) => index === 0 ? { ...message, contextTruncatedBefore: true } : message);
      }
      messages.unshift(...recent);
      break;
    }
  }
  signal.throwIfAborted();
  return messages;
}

function unanchoredContinuationText(sourceId: string, events: readonly SessionStreamEvent[]): readonly ContinuationMessage[] {
  const parts = new Map<string, { text: string; complete: boolean; owner: string; at: number | null }>();
  for (const event of events) {
    if (event.type !== "content.delta" && event.type !== "content.completed") continue;
    const prior = parts.get(event.data.partId);
    if (event.type === "content.delta" && prior?.complete === true) continue;
    if (event.data.kind !== "text" && !(event.data.kind === undefined && prior !== undefined)) continue;
    const text = event.type === "content.delta" ? (prior?.text ?? "") + event.data.delta : event.data.value;
    if (typeof text !== "string") continue;
    const at = event.type === "content.completed" ? Date.parse(event.meta.at) : NaN;
    parts.set(event.data.partId, { text, complete: event.type === "content.completed",
      owner: event.scope?.turnId ?? event.scope?.runId ?? (event.type === "content.completed" ? event.data.runId : undefined) ?? event.data.partId,
      at: Number.isFinite(at) ? at : null });
  }
  const messagesFor = (completeOnly: boolean) => {
    const rows = new Map<string, ContinuationMessage>();
    for (const part of parts.values()) {
      if (completeOnly && !part.complete) continue;
      const row = rows.get(part.owner);
      const text = { type: "text" as const, text: part.text };
      rows.set(part.owner, row === undefined ? { id: JSON.stringify([sourceId, "native-context", part.owner]), role: "assistant",
        parts: [text], contextSourceId: sourceId, contextAt: part.at } : { ...row, parts: [...row.parts, text] });
    }
    return [...rows.values()];
  };
  const messages = messagesFor(false);
  // A short partial prefix cannot establish what the model said before this bounded read.
  return continuationContextWindowReady(messages) ? messages : messagesFor(true);
}

/** The model's context snapshot needs text, not retained tool bodies or media. */
function projectContinuationText(sourceId: string, events: readonly MessageStreamEvent[]): readonly ContinuationMessage[] {
  const first = events[0];
  if (first?.type === "message.appended" && hasPartialStreamPrefix(events)
    && !continuationContextWindowReady(projectMessages(events))) {
    const prefix = first.data;
    events = events.filter(event => !((event.type === "message.appended" || event.type === "message.completed")
      && event.data.turnId === prefix.turnId && event.data.sequence === prefix.sequence
      && event.data.stepIndex === prefix.stepIndex));
  }
  const times = new Map<string, number | null>();
  for (const raw of events) {
    const event = messageProjectionEvent(raw);
    const time = Date.parse(raw.meta?.at ?? "");
    const at = Number.isFinite(time) ? time : null;
    if (event.type === "message.received") {
      const id = raw.meta?.id ?? `${event.data.turnId}:${event.data.sequence}`;
      times.set(`${id}:user`, at);
    } else if (event.type === "message.appended" || event.type === "message.completed" || event.type === "result.completed") {
      const id = `${event.data.turnId}:assistant`;
      if (!times.has(id)) times.set(id, at);
    } else if (event.type === "history.imported") {
      const id = raw.meta?.id ?? `${event.data.turnId}:${event.data.sequence}`;
      event.data.messages.forEach((_, index) => times.set(`${id}:imported:${index}`, at));
    }
  }
  return projectMessages(events).flatMap(message => {
    const parts = message.parts.filter(part => part.type === "text");
    return parts.length === 0 ? [] : [{ ...message, parts, contextSourceId: sourceId, contextAt: times.get(message.id) ?? null }];
  });
}

/**
 * A message as the fresh session reads it. The visible text drops a user's
 * image markers, so the ids are listed back: without them the model can see
 * that a picture was sent but has no way to look at it again.
 */
function continuationMessageText(message: EveMessage): string {
  const text = messageText(message);
  if (message.role !== "user") return text;
  const raw = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("");
  // Runtime-authored rows read as empty and carry nothing over.
  if (text.length === 0 && userMessageWithoutAttachedImageMarkers(raw).length > 0) return text;
  const images = attachedImagesInMessage(raw).map((image) =>
    `[attached image ${image.id}${image.filename === undefined ? "" : ` (${image.filename})`}; use chat_image with this id to see it]`);
  return [text, ...images].filter((part) => part.length > 0).join("\n");
}

function continuationTranscript(messages: readonly EveMessage[]): string {
  const lines = messages
    .map((message) => {
      const text = continuationMessageText(message);
      return text.length === 0 ? null : `${message.role === "user" ? "user" : "assistant"}: ${text}`;
    })
    .filter((line): line is string => line !== null);
  return lines.join("\n\n");
}

/** Carries any context needed after a dead session into the next turn. */
export function turnClientContext(priorContext: string | undefined): string[] | undefined {
  return priorContext === undefined ? undefined : [priorContext];
}

/**
 * The turn a replayed prefix ends inside, if eve is still running it. A chat
 * left mid-turn (by switching chats, or by a reload) replays with a
 * `turn.started` and no terminal event, and has to be followed rather than
 * treated as settled. A session that ended is not one of those: eve appends
 * nothing more to a failed or completed session, so following the turn it died
 * in waits on a stream that is over and the chat says it is working for good.
 *
 * A turn that already ended stays ended, however many times it is started: a
 * redelivered queue message replays the start of a turn eve has since
 * completed, and following that turn again waits on events that will never come.
 */
export function liveTurnId(
  events: readonly MessageStreamEvent[],
  options: { readonly includeInputWait?: boolean } = {}
): string | undefined {
  let live: string | undefined;
  // A turn eve holds on a person: settled for the reader, as the session.waiting
  // that ended it was before eve 0.69, until an answer or steering resumes it.
  let held: string | undefined;
  const ended = new Set<string>();
  for (const event of events) {
    if (isTurnTerminal(event)) ended.add(event.data.turnId);
    if (event.type === "session.failed" && live !== undefined) ended.add(live);
    if (event.type === "turn.started" || event.type === "input.resolved") {
      live = ended.has(event.data.turnId) ? undefined : event.data.turnId;
      held = undefined;
    } else if (isHeldOnPerson(event)) {
      if (event.data.turnId === live || (options.includeInputWait && !ended.has(event.data.turnId))) held = event.data.turnId;
      live = undefined;
    } else if (isTurnTerminal(event) && event.data.turnId === live) live = undefined;
    else if (event.type === "session.waiting" || event.type === "session.failed" || event.type === "session.completed") {
      live = undefined;
      held = undefined;
    } else if (held !== undefined && eventTurn(event).turnId === held && !ended.has(held)) {
      live = held;
      held = undefined;
    }
  }
  return live ?? (options.includeInputWait && held !== undefined && !ended.has(held) ? held : undefined);
}

function isHeldOnPerson(event: MessageStreamEvent): event is Extract<MessageStreamEvent, { type: "turn.waiting" }> {
  return event.type === "turn.waiting" && event.data.on === "input";
}

/**
 * The turn a hydrated chat is still inside, bounded suffix cuts included. A
 * page can begin in the middle of the turn eve is running, and that turn's
 * `turn.started` is then older history, so the events alone read as a settled
 * chat: mounting it that way tells the person their session ended while eve is
 * still answering them. A stream that merely stops mid-turn is a different
 * thing, and stays settled, so only a page that says it was cut infers this.
 *
 */
export function hydrationLiveTurnId(
  hydration: ChatHydration,
  options: { readonly includeInputWait?: boolean } = {}
): string | undefined {
  const live = liveTurnId(hydration.events, options);
  if (live !== undefined || hydration.midTurn !== true) return live;
  const ended = new Set<string>();
  const started = new Set<string>();
  for (const event of hydration.events) {
    if (isTurnTerminal(event)) ended.add(event.data.turnId);
    if (event.type === "turn.started") started.add(event.data.turnId);
  }
  return openTurnWithoutStart(hydration.events, ended, started);
}

/** Live terminal events can settle a turn before the shell's replay catches up. */
export function followedTurnId(
  hydration: ChatHydration,
  liveSession: Pick<ChatHydration["session"], "sessionId" | "streamIndex"> | undefined,
  liveEvents: readonly MessageStreamEvent[]
): string | undefined {
  const followed = hydrationLiveTurnId(hydration);
  if (liveSession?.sessionId === undefined) return followed;
  if (liveSession.sessionId !== hydration.session.sessionId) return undefined;
  // An older hook seed cannot settle a newer replay discovered in another tab.
  if (liveSession.streamIndex < hydration.session.streamIndex) return followed;
  const current = hydrationLiveTurnId({ ...hydration, events: [...hydration.events, ...liveEvents] });
  return current === followed ? followed : undefined;
}

/**
 * The turn a prefix ends inside when the prefix does not contain that turn's
 * `turn.started`.
 */
function openTurnWithoutStart(
  events: readonly MessageStreamEvent[],
  ended: ReadonlySet<string>,
  started: ReadonlySet<string>
): string | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event === undefined) continue;
    if (event.type === "session.waiting" || event.type === "session.failed" || event.type === "session.completed"
      || isHeldOnPerson(event)) {
      return undefined;
    }
    const { turnId } = eventTurn(event);
    if (turnId === undefined) continue;
    return ended.has(turnId) || started.has(turnId) ? undefined : turnId;
  }
  return undefined;
}

/** The turn and durable sequence an event carries, when it carries them. */
function eventTurn(event: MessageStreamEvent): { readonly sequence?: number; readonly turnId?: string } {
  const data: unknown = (event as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return {};
  const { sequence, turnId } = data as { sequence?: unknown; turnId?: unknown };
  return {
    sequence: typeof sequence === "number" && Number.isSafeInteger(sequence) ? sequence : undefined,
    turnId: typeof turnId === "string" ? turnId : undefined
  };
}

/**
 * The durable sequence of the turn still open at the end of this event prefix,
 * or of `openTurn` when the caller already knows which turn that is.
 */
export function liveTurnSequence(
  events: readonly MessageStreamEvent[],
  openTurn?: string
): number | undefined {
  const turnId = openTurn ?? liveTurnId(events);
  if (turnId === undefined) return undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "turn.started" || event.data.turnId !== turnId) continue;
    return event.data.sequence;
  }
  // A page that begins inside the turn has no start to read the sequence from,
  // and every event of a turn carries the same durable sequence anyway.
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    const turn = eventTurn(event);
    if (turn.turnId === turnId && turn.sequence !== undefined) return turn.sequence;
  }
  return undefined;
}

/**
 * The durable sequence a running chat can ask the runtime about, including the
 * turn eve runs on from an approval that was answered after the parked turn
 * ended. That work is a durable turn of its own, and the stream reports it with
 * an empty turn id and no `turn.started`, so there is no turn to name it by:
 * its events carry the sequence the runtime knows it as, and that is the only
 * handle a browser has on it. Without one, a browser whose response stream
 * missed the closing `session.waiting` has nothing to check the turn against
 * and goes on saying it is thinking until it is reloaded.
 */
export function runningTurnSequence(
  events: readonly MessageStreamEvent[],
  openTurn?: string
): number | undefined {
  const named = liveTurnSequence(events, openTurn);
  if (named !== undefined) return named;
  return unnamedTurnSequence(events);
}

/**
 * The sequence of the turn a prefix ends inside when that turn has no id at
 * all. Only the newest sequence counts: an older nameless turn is one this
 * prefix has already read past, and a prefix that ends in a named turn is one
 * `liveTurnSequence` has already had its say about.
 */
function unnamedTurnSequence(events: readonly MessageStreamEvent[]): number | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event === undefined) continue;
    const { sequence, turnId } = eventTurn(event);
    if (sequence === undefined) continue;
    return turnId === "" ? sequence : undefined;
  }
  return undefined;
}

function isTurnTerminal(
  event: MessageStreamEvent
): event is Extract<MessageStreamEvent, { type: "turn.cancelled" | "turn.completed" | "turn.failed" }> {
  return event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed";
}

/**
 * Follows a chat's durable stream on from the replay cursor until the turn it
 * was left inside reaches its session boundary, reporting each event so the
 * transcript streams while it finishes. eve's session stream is the resume
 * path: the turn keeps running on the server whether or not anything watches
 * it. Reading to the boundary rather than to `turn.completed` is what eve's own
 * send does, and it is the event that says whether the session is still taking
 * messages, so the returned state is a cursor the chat can carry on sending from.
 * A caller reconciling a stale local send may cross unrelated waiting
 * boundaries until its supplied predicate confirms the matching receipt.
 */
export async function followTurn(
  hydration: ChatHydration,
  token: SessionToken,
  onEvent: (event: MessageStreamEvent) => void,
  options: { readonly signal?: AbortSignal; readonly stopAtBoundary?: () => boolean; readonly onProgress?: ReplayOptions["onProgress"] } = {}
): Promise<ChatSessionState> {
  const { sessionId } = hydration.session;
  if (sessionId === undefined) throw new Error("This chat has no session to follow.");
  const session = eveClient(token, sessionId).sessions.attach(sessionId, { streamIndex: hydration.session.streamIndex, inbox: hydration.session.inbox });
  const nativeEvents = hydration.nativeEvents?.filter(event => event.meta.position.line < hydration.session.streamIndex);
  let history = new NativeChatHistory(session, nativeEvents);
  let unseeded = hydration.session.streamIndex > 0 && !nativeEvents?.length;
  let events = hydration.events;
  for (;;) {
    let boundary: "closed" | "open" | "waiting" = "open";
    let restoreOwnership = false;
    for await (const commit of history.read({ signal: options.signal, startIndex: hydration.session.streamIndex,
      reconnect: LIVE_TURN_RECONNECT_POLICY })) {
      if (unseeded && activeTurn(commit.state.view) === undefined) {
        if (history.nativeEvents.every(event => event.type === "delivery.admitted")) continue;
        restoreOwnership = true;
        break;
      }
      unseeded = false;
      for (const event of commit.events) onEvent(event);
      if (commit.cursor < hydration.session.streamIndex) continue;
      events = appendChatReplayEvents(events, commit.events);
      options.onProgress?.({ ...hydration, events, nativeEvents: history.nativeEvents, nativeState: commit.state,
        session: { ...session.state, streamIndex: commit.cursor } });
      // A turn held on a person waits there until they answer, without the
      // session.waiting its end used to bring.
      if (history.closed) boundary = "closed";
      // A deck's first pause precedes its sibling questions; stopping there would show one of them.
      else if (questionBatchOpening(commit.state.view)) continue;
      // Idle means no working turn or task and no queued delivery; a settled turn with a
      // queued follow-up, or a send not yet started, is not a place to stop.
      else if (idle(commit.state.view)) boundary = "waiting";
      else continue;
      break;
    }
    if (restoreOwnership) {
      const recovered = await recoverNativeTurn(sessionId, token, hydration.session.streamIndex,
        hydration.session.streamIndex, [], TRANSCRIPT_PAGE_BYTE_BUDGET, options);
      history = new NativeChatHistory(session, recovered.nativeEvents);
      unseeded = false;
      continue;
    }
    const state = { ...session.state, streamIndex: history.cursor };
    if (boundary === "open") return state;
    if (boundary === "closed") return { ...state, closed: true };
    if (options.stopAtBoundary?.() === false) continue;
    return { ...state, waiting: true };
  }
}

function isSessionBoundary(event: MessageStreamEvent): boolean {
  return event.type === "session.waiting" || event.type === "session.completed" || event.type === "session.failed";
}

export function projectHydrationMessages(hydration: ChatHydration): readonly EveMessage[] {
  const native = hydration.nativeState ?? (hydration.nativeEvents === undefined ? undefined : conversationOf(hydration.nativeEvents));
  return native === undefined ? projectMessages(hydration.events)
    : [...projectMessages(hydration.events.slice(0, hydration.priorCount ?? 0)), ...nativeTranscriptMessages(native)];
}

/** Projects read-only archived v26 history into Puffle's display format. */
export function projectMessages(events: readonly MessageStreamEvent[], options?: Parameters<typeof createLegacyTranscript>[0]): readonly EveMessage[] {
  const projection = createLegacyTranscript(options);
  const normalized: TranscriptReducerEvent[] = [];
  const unfinished: { before: EveMessageData; turnId: string }[] = [];
  for (const event of events) {
    if (event.type === "message.received" && (isGoalDispatchMarker(event.data.message) || isRuntimeAuthoredMessage(event.data))) continue;
    const next = withEventMeta(messageProjectionEvent(event));
    if (next.type === "turn.completed" || next.type === "turn.cancelled" || next.type === "turn.failed") {
      unfinished.push({ before: { messages: projection.messages }, turnId: next.data.turnId });
    }
    normalized.push(next);
    projection.read(browserActivityEvent(next));
    if (next.type !== "result.completed") continue;
    const result = parseAutomationDefinitionResult(next.data.result);
    if (result !== null) projection.read(withEventMeta({
      type: "message.completed", meta: next.meta,
      data: { finishReason: "stop", message: result.finalOutput,
        sequence: next.data.sequence, stepIndex: next.data.stepIndex, turnId: next.data.turnId }
    }));
  }
  let projected: EveMessageData = { messages: projection.messages };
  for (const { before, turnId } of unfinished) projected = keepUnfinishedToolParts(before, projected, turnId);
  for (const event of normalized) {
    projected = withoutEmptyDeliveryText(event, projected);
    if (event.type === "message.received") {
      const deliveryIds = event.meta?.deliveryIds;
      const stepIndex = (event.data as { stepIndex?: unknown }).stepIndex;
      if ((deliveryIds?.length ?? 0) > 0 || typeof stepIndex === "number" && Number.isSafeInteger(stepIndex) && stepIndex > 0) {
        projected = { messages: projected.messages.map(message => {
          if (message.id !== `${event.meta?.id}:user`) return message;
          const delivered = deliveryIds?.length ? withMessageDeliveryIds(message, deliveryIds) : message;
          return typeof stepIndex === "number" && Number.isSafeInteger(stepIndex) && stepIndex > 0
            ? { ...delivered, metadata: { ...delivered.metadata, stepIndex } } : delivered;
        }) };
      }
    }
    trackActivityTiming({ messages: [] }, projected, event);
  }
  return filterTranscriptMessages(projected.messages);
}

/** Which projection a chat's transcript is rendered from. */
export interface TranscriptSourceState {
  /** The shell is following a turn into the replayed prefix, not this hook. */
  readonly attached: boolean;
  /** The followed turn was lost, so new hook messages append to its replay. */
  readonly abandoned: boolean;
  /** The hook has a send in flight, whose optimistic message only it has. */
  readonly sending: boolean;
  /** How many events the hook has streamed itself. */
  readonly liveEvents: number;
}

/** An older replay must not replace a live answer, even just after it settles. */
export function shouldAttachReplay(
  hydration: ChatHydration,
  liveSessionId: string | undefined,
  liveEvents: readonly MessageStreamEvent[]
): boolean {
  if (liveSessionId !== undefined && liveSessionId !== hydration.session.sessionId) return false;
  if (liveTurnId(liveEvents) !== undefined) return false;
  const turnId = hydrationLiveTurnId(hydration);
  if (turnId === undefined) return false;
  const sequence = liveTurnSequence(hydration.events, turnId);
  return !liveEvents.some((event) => {
    const observed = eventTurn(event);
    return observed.turnId === turnId
      || (sequence !== undefined && observed.sequence !== undefined && observed.sequence >= sequence);
  });
}

/**
 * Whether the transcript reads the live hook's projection or the replayed
 * durable prefix. Every turn sent from this mount lives in the hook and nowhere
 * else: nothing re-reads the prefix while the chat stays open, so reading it
 * again once a turn settles drops the exchange just answered, and empties a
 * chat whose first turn was sent here. The prefix is the more complete one only
 * while the shell is following a turn and before this mount has sent anything.
 */
export function transcriptSource(state: TranscriptSourceState): "live" | "merged" | "replay" {
  if (state.attached) return state.abandoned ? "merged" : "replay";
  return state.sending || state.liveEvents > 0 ? "live" : "replay";
}

/**
 * Whether the transcript can show the otherwise empty working state. The Eve
 * hook may publish `submitted` one render before its optimistic user message.
 * Holding the indicator for that frame keeps a new turn in reading order: the
 * question appears first, then Puffle's activity appears beneath it.
 */
export function showPendingActivity(running: boolean, drawnMessageCount: number): boolean {
  return running && drawnMessageCount > 0;
}

/**
 * Asks eve to cancel a turn by id. The binding's own `cancel()` only reaches
 * the turn that binding sent, and the console also has to cancel a turn it is
 * merely following after a reload, which is why the turn id is named here.
 * `no_active_turn` means the runtime has no session to cancel in, so a turn the
 * console is still watching is one nothing is running any more.
 */
export async function cancelTurn(
  sessionId: string,
  turnId: string | undefined,
  token: SessionToken
): Promise<CancelSessionResult["status"]> {
  try {
    await eveClient(token).sessions.attach(sessionId).cancel(turnId === undefined ? undefined : { turnId });
    return "accepted";
  } catch (error) {
    if (error instanceof SessionNotActiveError && !error.retryable) return "no_active_turn";
    throw error;
  }
}

/** Flattens an eve message projection into the plain text the transcript renders. */
export function messageText(message: EveMessage): string {
  const text = message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
  const imageClean = message.role === "user" ? userMessageWithoutAttachedImageMarkers(text) : text;
  const visible = message.role === "user" ? safelyCleanFileReferences(imageClean) : imageClean;
  return message.role === "user" && (isGoalDispatchMarker(visible) || isRuntimeAuthoredMessage({ message: visible })) ? "" : visible;
}

function safelyCleanFileReferences(message: string): string {
  try { return parseAttachmentReferences(message).message; }
  catch { return message; }
}

/** Removes runtime inputs from browser transcripts, including older stored rows. */
export function filterTranscriptMessages(messages: readonly EveMessage[]): readonly EveMessage[] {
  return messages.filter((message) => {
    if (message.role !== "user") return true;
    const text = message.parts.filter((part) => part.type === "text").map((part) => part.text).join("").trim();
    return !isGoalDispatchMarker(text) && !isRuntimeAuthoredMessage({ message: text });
  });
}

/**
 * Projects the session's turn boundaries into the rows the Sessions list
 * shows. This is the same data the old chat_runs table held, read from the
 * event stream that already carries it.
 */
export function runsFromEvents(events: readonly MessageStreamEvent[]): ChatRun[] {
  const runs = new Map<string, ChatRun>();
  // An empty delivery only captions a participant question that went
  // unanswered: a turn woken purely by the runtime (a background task
  // completing) asked nobody anything, so its silent delivery draws nothing,
  // caption included.
  const participantTurns = new Set<string>();
  const emptyDeliveries = new Set<string>();
  for (const event of events) {
    const at = event.meta?.at ?? new Date().toISOString();
    if (event.type === "turn.started") {
      const { turnId } = event.data;
      runs.set(turnId, { id: turnId, status: "running", startedAt: at, finishedAt: null, error: null });
      continue;
    }
    if (event.type === "message.received" && !isRuntimeAuthoredMessage(event.data)) {
      participantTurns.add(event.data.turnId);
      continue;
    }
    // A failed session ends the turn it died in, which never gets a
    // `turn.failed` of its own, so the transcript would report that turn as
    // still working.
    if (event.type === "session.failed") {
      for (const [id, run] of runs) {
        if (run.status !== "running") continue;
        runs.set(id, { ...run, status: "failed", finishedAt: at, error: event.data.message });
      }
      continue;
    }
    if (
      event.type === "message.completed"
      && event.data.finishReason !== "tool-calls"
      && event.data.message === null
    ) {
      emptyDeliveries.add(event.data.turnId);
      continue;
    }
    if (event.type !== "turn.completed" && event.type !== "turn.cancelled" && event.type !== "turn.failed") continue;
    const { turnId } = event.data;
    const run = runs.get(turnId);
    if (!run) continue;
    if (event.type === "turn.completed") runs.set(turnId, { ...run, status: "done", finishedAt: at });
    else if (event.type === "turn.cancelled" || isMemberStopFailure(event)) {
      runs.set(turnId, { ...run, status: "stopped", finishedAt: at });
    } else runs.set(turnId, { ...run, status: "failed", finishedAt: at, error: event.data.message });
  }
  for (const turnId of emptyDeliveries) {
    const run = runs.get(turnId);
    if (run !== undefined && participantTurns.has(turnId)) {
      runs.set(turnId, { ...run, outcome: "empty-delivery" });
    }
  }
  return [...runs.values()];
}

/**
 * Eve settles a turn as cancelled only through its own workflow cancel, which
 * can take minutes. The console's direct stop aborts the model call instead,
 * and eve records that as a failed turn whose error carries this name, so the
 * transcript reads it back as the stop it was.
 */
export const MEMBER_STOPPED_ERROR_NAME = "MemberStoppedTurnError";

export function isMemberStopFailure(event: Extract<MessageStreamEvent, { type: "turn.failed" }>): boolean {
  return event.data.details?.name === MEMBER_STOPPED_ERROR_NAME;
}

/** The time each turn spent parked on a person, in milliseconds, keyed by turn id. See {@link advanceTurnWait}. */
export function turnWaitMilliseconds(events: readonly MessageStreamEvent[]): ReadonlyMap<string, number> {
  return turnWaitSpans(events).waits;
}

/** When each turn's still-open wait on the person began, in epoch milliseconds, by turn id. */
export function turnOpenWaitStarts(events: readonly MessageStreamEvent[]): ReadonlyMap<string, number> {
  return turnWaitSpans(events).open;
}

function turnWaitSpans(events: readonly MessageStreamEvent[]): { waits: ReadonlyMap<string, number>; open: ReadonlyMap<string, number> } {
  const waits = new Map<string, TurnWait>();
  const running = new Set<string>();
  const advance = (turnId: string, event: MessageStreamEvent) =>
    waits.set(turnId, advanceTurnWait(waits.get(turnId) ?? NO_TURN_WAIT, event));
  for (const event of events) {
    if (Number.isNaN(Date.parse(event.meta?.at ?? ""))) continue;
    const turnId = (event as { data?: { turnId?: unknown } }).data?.turnId;
    if (event.type === "session.failed") {
      for (const id of running) advance(id, event);
      running.clear();
      continue;
    }
    if (typeof turnId !== "string") continue;
    if (event.type === "turn.started") running.add(turnId);
    else if (event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed") {
      advance(turnId, event);
      running.delete(turnId);
    } else if (running.has(turnId)) advance(turnId, event);
  }
  const milliseconds = new Map([...waits].map(([turnId, wait]) => [turnId, wait.ms]));
  // A stored turn replays only its ending, so its row carries the wait it measured live.
  for (const event of events) {
    if (event.type !== "turn.completed" && event.type !== "turn.cancelled" && event.type !== "turn.failed") continue;
    const waitedMs = (event.data as { waitedMs?: unknown }).waitedMs;
    if (typeof waitedMs === "number" && Number.isFinite(waitedMs) && waitedMs > (milliseconds.get(event.data.turnId) ?? 0)) {
      milliseconds.set(event.data.turnId, waitedMs);
    }
  }
  const open = new Map([...waits].flatMap(([turnId, wait]) => wait.since === undefined ? [] : [[turnId, wait.since] as const]));
  return { waits: milliseconds, open };
}

/**
 * How long each finished turn took, in seconds, keyed by turn id. The transcript
 * says how long a turn worked, and the honest source for that is the boundary
 * events the session already carries: a turn replayed tomorrow took as long as
 * it took, where anything measured while rendering would report how long the
 * page has been open. A turn still running, or one whose boundaries carry no
 * timestamp, is left out rather than given a number nobody can stand behind.
 * Time the turn sat parked on a request for a person is subtracted: it is the
 * waiter's span, not work.
 */
export function turnSeconds(events: readonly MessageStreamEvent[]): ReadonlyMap<string, number> {
  const seconds = new Map<string, number>();
  const waits = turnWaitMilliseconds(events);
  for (const run of runsFromEvents(events)) {
    if (run.finishedAt === null) continue;
    const started = Date.parse(run.startedAt);
    const finished = Date.parse(run.finishedAt);
    if (Number.isNaN(started) || Number.isNaN(finished) || finished < started) continue;
    const worked = finished - started - (waits.get(run.id) ?? 0);
    seconds.set(run.id, Math.max(1, Math.round(worked / 1000)));
  }
  return seconds;
}

/**
 * Projects durable event times onto the message ids eve's reducer assigns.
 * User messages happened when Eve received them; assistant messages happened
 * when their last model message completed, or when their turn ended if no
 * model message completion was recorded. Events without durable times are
 * ignored, because a replay must not report when the page happened to open.
 */
export function messageTimestampsFromEvents(events: readonly MessageStreamEvent[]): ReadonlyMap<string, string> {
  const timestamps = new Map<string, string>();
  const assistantCompletions = new Map<string, string>();
  const assistantTerminals = new Map<string, string>();

  for (const event of events) {
    const at = event.meta?.at;
    if (typeof at !== "string") continue;
    if (event.type === "message.received") {
      if (isRuntimeAuthoredMessage(event.data) || isGoalDispatchMarker(event.data.message)) continue;
      const receivedId = event.meta?.id
        ?? (typeof event.data.sequence === "number"
          ? `${projectionTurnId(event.data.turnId, event.data.sequence)}:${event.data.sequence}`
          : event.data.turnId);
      timestamps.set(`${receivedId}:user`, at);
    } else if (event.type === "message.completed") {
      assistantCompletions.set(projectionTurnId(event.data.turnId, event.data.sequence), at);
    } else if (
      event.type === "turn.completed"
      || event.type === "turn.cancelled"
      || event.type === "turn.failed"
    ) {
      assistantTerminals.set(projectionTurnId(event.data.turnId, event.data.sequence), at);
    }
  }

  for (const [turnId, at] of assistantCompletions) {
    timestamps.set(`${turnId}:assistant`, at);
  }
  for (const [turnId, at] of assistantTerminals) {
    if (!assistantCompletions.has(turnId)) timestamps.set(`${turnId}:assistant`, at);
  }

  return timestamps;
}

/**
 * How many calls to either VM-backed tool the transcript holds, and which tool
 * drove it last. Callers scope messages to the active turn before using this
 * activity to drive a screen; replayed history can also increase the count.
 */
export function computerActivity(messages: readonly EveMessage[]): { calls: number; tool: "browser" | "computer" | null; browserClosed: boolean } {
  let calls = 0;
  let tool: "browser" | "computer" | null = null;
  let browserClosed = false;
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "dynamic-tool" && (part.toolName === "computer" || part.toolName === "browser")) {
        calls += 1;
        tool = part.toolName;
        if (part.toolName === "browser") {
          const output = part.state === "output-available" ? part.output : undefined;
          browserClosed = typeof output === "object" && output !== null
            && "ok" in output && output.ok === true && "code" in output && output.code === "closed";
        }
      }
    }
  }
  return { calls, tool, browserClosed };
}

/** Something a turn made or saw, ready to draw in the transcript. */
export interface TurnMedia {
  /**
   * A still of the desktop, a video of it while something was happening, or an
   * image the turn made in its sandbox and asked to show.
   */
  readonly kind: "file" | "image" | "recording" | "screen" | "site";
  /** The call it came from, which is also what makes it stable across renders. */
  readonly key: string;
  readonly mediaType: string;
  /** A published site: its id, for sharing, its name and live version. */
  readonly siteId?: string;
  readonly title?: string;
  readonly version?: number;
  /** The delivered file's stable name and byte count. */
  readonly filename?: string;
  readonly bytes?: number;
  /** What it is, for the alt text: a filename, or a line the turn wrote. */
  readonly label?: string;
  /** The line the turn wrote about an image it showed, when it wrote one. */
  readonly caption?: string;
  readonly screenSource?: "browser";
  readonly screenshotKind?: "redacted_page_evidence";
  readonly capturedAt?: string;
  readonly pageOrigin?: string;
  readonly incomplete?: boolean;
  readonly truncated?: boolean;
  readonly earlier?: boolean;
  /** An inline data URL for live media, or an authenticated URL for stored media. */
  readonly url: string;
}

/** A saved image this app serves: a chat member's media route, or a published chat's public one. */
function storedImageUrl(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith("/api/chats/") || value.startsWith("/api/public/chats/"));
}

/**
 * The visual one tool call produced, if it produced one.
 *
 * The bytes are already in the chat: a call's result is part of the durable
 * stream, so a screenshot the model looked at is a screenshot the transcript
 * holds, and reading it here is what puts it in front of the user instead of
 * leaving it as something only the model saw. That also makes it replayable,
 * where the computer pane can only ever show the desktop as it is now.
 *
 * `show_image` is the other way bytes get in, and the one that matters for work
 * with nothing to do with the desktop: a chart the turn drew in its sandbox is a
 * finished picture, and this is what carries it to the page instead of a
 * screenshot of a file opened in a browser.
 */
export function turnMedia(part: EveMessagePart): TurnMedia | undefined {
  if (part.type !== "dynamic-tool") return undefined;
  if (part.state !== "output-available") return undefined;
  const output = part.output;
  if (typeof output !== "object" || output === null) return undefined;
  if (part.toolName === "deliver_file") {
    const { ok, filename, mediaType, bytes, downloadUrl } = output as Record<string, unknown>;
    if (
      ok !== true ||
      typeof filename !== "string" || filename.length === 0 ||
      typeof mediaType !== "string" || mediaType.length === 0 ||
      typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 ||
      typeof downloadUrl !== "string" || !downloadUrl.startsWith("/api/chats/")
    ) return undefined;
    return { kind: "file", key: part.toolCallId, filename, mediaType, bytes, url: downloadUrl };
  }
  if (part.toolName === "site") {
    const { ok, action, siteId, title, url, version } = output as Record<string, unknown>;
    if (
      ok !== true || (action !== "publish" && action !== "restore") ||
      typeof siteId !== "string" || siteId.length === 0 ||
      typeof title !== "string" || title.length === 0 ||
      typeof url !== "string" || !url.startsWith("https://") ||
      typeof version !== "number" || !Number.isSafeInteger(version) || version <= 0
    ) return undefined;
    return { kind: "site", key: part.toolCallId, mediaType: "text/html", siteId, title, version, url };
  }
  if (part.toolName === "show_image") {
    const { imageBase64, imageUrl, mediaType, filename, caption } = output as Record<string, unknown>;
    const type = typeof mediaType === "string" && mediaType.length > 0 ? mediaType : "image/png";
    const inlineUrl = typeof imageBase64 === "string" && imageBase64.length > 0
      ? `data:${type};base64,${imageBase64}`
      : undefined;
    const storedUrl = storedImageUrl(imageUrl)
      ? imageUrl
      : undefined;
    const url = inlineUrl ?? storedUrl;
    if (url === undefined) return undefined;
    const label = [caption, filename].find((value) => typeof value === "string" && value.length > 0);
    return {
      kind: "image",
      key: part.toolCallId,
      mediaType: type,
      ...(typeof label === "string" ? { label } : {}),
      ...(typeof caption === "string" && caption.length > 0 ? { caption } : {}),
      url
    };
  }
  if (part.toolName === "browser") {
    const screenshot = (output as Record<string, unknown>).screenshot;
    if (typeof screenshot !== "object" || screenshot === null) return undefined;
    const { base64, imageUrl, mediaType, kind, capturedAt, pageOrigin, incomplete, truncated, earlier } = screenshot as Record<string, unknown>;
    const type = typeof mediaType === "string" && mediaType.length > 0 ? mediaType : "image/png";
    const url = typeof base64 === "string" && base64.length > 0
      ? `data:${type};base64,${base64}`
      : storedImageUrl(imageUrl)
        ? imageUrl
        : undefined;
    if (url === undefined) return undefined;
    let origin: string | undefined;
    if (typeof pageOrigin === "string") {
      try {
        const parsed = new URL(pageOrigin);
        if (["http:", "https:"].includes(parsed.protocol) && parsed.origin === pageOrigin) origin = pageOrigin;
      } catch {}
    }
    return {
      kind: "screen", key: part.toolCallId, mediaType: type, url, screenSource: "browser",
      ...(kind === "redacted_page_evidence" ? { screenshotKind: kind } : {}),
      ...(typeof capturedAt === "string" && Number.isFinite(Date.parse(capturedAt)) ? { capturedAt: new Date(capturedAt).toISOString() } : {}),
      ...(origin ? { pageOrigin: origin } : {}),
      ...(typeof incomplete === "boolean" ? { incomplete } : {}),
      ...(typeof truncated === "boolean" ? { truncated } : {}),
      ...(earlier === true ? { earlier: true } : {})
    };
  }
  if (part.toolName !== "computer") return undefined;
  const { screenshotBase64, imageUrl, videoBase64, mediaType } = output as Record<string, unknown>;
  if (typeof videoBase64 === "string" && videoBase64.length > 0) {
    const type = typeof mediaType === "string" && mediaType.length > 0 ? mediaType : "video/webm";
    return { kind: "recording", key: part.toolCallId, mediaType: type, url: `data:${type};base64,${videoBase64}` };
  }
  const type = typeof mediaType === "string" && mediaType.startsWith("image/") ? mediaType : "image/png";
  const url = typeof screenshotBase64 === "string" && screenshotBase64.length > 0
    ? `data:${type};base64,${screenshotBase64}`
    : storedImageUrl(imageUrl)
      ? imageUrl
      : undefined;
  if (url === undefined) return undefined;
  return { kind: "screen", key: part.toolCallId, mediaType: type, url };
}

/**
 * What a finished turn leaves on the page: every recording it made, and the last
 * screen that has not been superseded by browser activity.
 *
 * A turn that worked on the desktop can screenshot twenty times, and twenty
 * stills of the same window is not evidence, it is a wall. Earlier browser
 * captures stay in the turn's trace, not the primary latest-state display.
 *
 * Every shown image stays, and all of them: a turn asked for three charts drew
 * three charts, and dropping two of them puts the reply in front of a page that
 * does not have what it says it has.
 */
export function shownMedia(media: readonly TurnMedia[]): readonly TurnMedia[] {
  let lastScreen: TurnMedia | undefined;
  for (let index = media.length - 1; index >= 0; index -= 1) {
    if (media[index]?.kind === "screen" && !(media[index]?.screenSource === "browser" && media[index]?.earlier)) {
      lastScreen = media[index];
      break;
    }
  }
  return media.filter((item) => item.kind !== "screen" || item === lastScreen);
}

/** Every visual the tool calls in one message produced, in order. */
export function messageMedia(message: EveMessage): readonly TurnMedia[] {
  const media: TurnMedia[] = [];
  let laterBrowserCall = false;
  for (let index = message.parts.length - 1; index >= 0; index--) {
    const part = message.parts[index]!;
    const item = turnMedia(part);
    if (item !== undefined) media.push(item.screenSource === "browser" && laterBrowserCall ? { ...item, earlier: true } : item);
    if (part.type === "dynamic-tool" && part.toolName === "browser"
        && (typeof part.input !== "object" || part.input === null || !("action" in part.input) || part.input.action !== "mark")) laterBrowserCall = true;
  }
  return media.reverse();
}

/**
 * The pages the turn's web searches read, distinct and in the order they were
 * found. The answer's own links are what the model chose to cite; this is what
 * it actually looked at, so a reply that names no source still shows where it
 * came from.
 */
export function messageSources(message: EveMessage): readonly WebSearchSource[] {
  return mergeWebSearchSources(message.parts.map((part) => {
    if (part.type !== "dynamic-tool" || part.toolName !== "web_search") return [];
    if (part.state !== "output-available") return [];
    return webSearchSources(part.output);
  }));
}

/**
 * Whether a dynamic-tool input request has already advanced. Only a real
 * response or a later terminal state for the same tool call counts: a later
 * ordinary user/assistant message does not resolve a parked approval.
 */
export function continuedAfterInputRequest(
  messages: readonly EveMessage[],
  messageIndex: number,
  parts: readonly EveMessagePart[],
  partIndex: number
): boolean {
  const current = parts[partIndex];
  if (current?.type !== "dynamic-tool") return false;
  const request = current.toolMetadata?.eve?.inputRequest;
  if (request === undefined) return false;
  if (current.toolMetadata?.eve?.inputResponse !== undefined) return true;
  const toolCallId = current.toolCallId;
  if (toolCallId === undefined) return false;
  for (let mi = messageIndex; mi < messages.length; mi++) {
    const messageParts = messages[mi]?.parts ?? [];
    const startPi = mi === messageIndex ? partIndex + 1 : 0;
    for (let pi = startPi; pi < messageParts.length; pi++) {
      const part = messageParts[pi];
      if (part?.type !== "dynamic-tool") continue;
      if (part.toolCallId !== toolCallId) continue;
      if (part.toolMetadata?.eve?.inputResponse !== undefined) return true;
      const state = part.state;
      if (state === "output-denied" || state === "output-error" || state === "approval-responded") return true;
      if (state === "output-available" && part.partial !== true) return true;
    }
  }
  return false;
}

/**
 * A chat's messages as one block of text, for the chat index the sidebar's
 * search reads. The browser has already replayed the transcript to draw it, so
 * flattening it here costs nothing and keeps the search off eve's stream, which
 * only answers one session at a time.
 */
export function searchTextFromMessages(messages: readonly EveMessage[]): string {
  return messages
    .map((message) => messageText(message))
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * The title a send should file for the chat, or null to leave the existing one
 * alone. Only the message that opens the whole conversation names it, and the
 * live session's own history does not decide that: a rolled-over chat's
 * replacement session starts empty while the conversation it continues is
 * already on screen and already named, so the events replayed into the chat
 * count too.
 */
export function openingTitle(
  text: string,
  attachmentCount: number,
  sessionMessageCount: number,
  replayedEventCount: number
): string | null {
  if (sessionMessageCount > 0 || replayedEventCount > 0) return null;
  if (isGoalDispatchMarker(text) || isRuntimeAuthoredMessage({ message: text })) return null;
  if (text.length > 0) return titleFromText(text);
  return titleFromText(`${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`);
}

export function titleFromText(text: string): string {
  const firstLine = text.split(/\r?\n/)[0]?.trim() || text.trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}
