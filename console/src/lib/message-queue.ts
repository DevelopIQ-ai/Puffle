import type { ComposerAttachment } from "@/lib/eve-chat";
import { parsePendingChatMessage, type PendingChatMessage } from "@/lib/pending-chat-message";

/** How many follow-ups can wait behind a running turn. */
export const MAX_QUEUED_MESSAGES = 10;

export interface QueuedMessage {
  /** Identifies the message while it waits, since two of them can read the same. */
  id: number;
  /** Survives copies between queues whose local numeric IDs can overlap. */
  queueId?: string;
  text: string;
  attachments: readonly ComposerAttachment[];
  /** Shares ownership with the original binary draft until its cleanup commits. */
  draftDeliveryId?: string;
  /** Set when sending it failed, which parks it until it is retried or removed. */
  failed?: boolean;
  /** Reserves this position while its original contents stay durably queued. */
  editing?: boolean;
  /** Stop holds waiting work until Resume or an accepted new request. */
  paused?: boolean;
  /** Durable boundary recorded before Eve receives this message. */
  delivery?: PendingChatMessage;
  /** Whether the durable boundary was only prepared or handed to Eve. */
  deliveryState?: "prepared" | "dispatched";
}

export function queueFull(queue: readonly QueuedMessage[]): boolean {
  return queue.length >= MAX_QUEUED_MESSAGES;
}

/** Adds a message to the back of the queue, so it is sent in the order it was typed. */
export function queueMessage(
  queue: readonly QueuedMessage[],
  message: { text: string; attachments: readonly ComposerAttachment[]; draftDeliveryId?: string }
): readonly QueuedMessage[] {
  if (queueFull(queue)) return queue;
  const queued = { id: nextId(queue), queueId: crypto.randomUUID(), ...message };
  return [...queue, queued];
}

/** Restores older work first without changing IDs owned by current sends. */
export function mergeQueued(earlier: readonly QueuedMessage[], current: readonly QueuedMessage[], origin: string): readonly QueuedMessage[] {
  const used = new Set(current.map((message) => message.id));
  const matched = new Set<number>();
  let id = nextId([...earlier, ...current]);
  const restored = earlier.map((message) => {
    const queueId = message.queueId ?? `${origin}:${message.id}`;
    const duplicate = current.findIndex((candidate, index) => !matched.has(index) && (
      candidate.queueId === queueId
      || (message.queueId === undefined && candidate.queueId === undefined
        && message.id === candidate.id && message.text === candidate.text
        && JSON.stringify(message.attachments.map(({ filename, mediaType, url }) => [filename, mediaType, url]))
          === JSON.stringify(candidate.attachments.map(({ filename, mediaType, url }) => [filename, mediaType, url])))
    ));
    if (duplicate !== -1) {
      matched.add(duplicate);
      return { ...current[duplicate], queueId };
    }
    const restoredId = used.has(message.id) ? id++ : message.id;
    used.add(restoredId);
    return { ...message, id: restoredId, queueId };
  });
  return [...restored, ...current.filter((_, index) => !matched.has(index))];
}

// Ids come from the queue itself rather than a counter, so a message removed
// and another queued cannot land on the id the first one had.
function nextId(queue: readonly QueuedMessage[]): number {
  return queue.reduce((highest, queued) => Math.max(highest, queued.id), 0) + 1;
}

export function dropQueued(queue: readonly QueuedMessage[], id: number): readonly QueuedMessage[] {
  return queue.filter((queued) => queued.id !== id);
}

/** A rendered candidate cannot revive a retired or already prepared delivery. */
export function queuedForDelivery(queue: readonly QueuedMessage[], candidate: QueuedMessage): QueuedMessage | undefined {
  const current = queue.find(message => candidate.queueId === undefined
    ? message === candidate
    : message.queueId === candidate.queueId);
  return current?.delivery !== undefined || current?.editing === true ? undefined : current;
}

/** Moves a waiting message one place without moving or crossing a delivery. */
export function moveQueued(
  queue: readonly QueuedMessage[],
  id: number,
  direction: -1 | 1,
  sending: number | null
): readonly QueuedMessage[] {
  const from = queue.findIndex(message => message.id === id);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= queue.length) return queue;
  const moving = queue[from]!;
  const neighbor = queue[to]!;
  if ([moving, neighbor].some(message => message.id === sending || message.delivery !== undefined)) return queue;
  const next = [...queue];
  next[from] = neighbor;
  next[to] = moving;
  return next;
}

/** Records enough delivery identity to retire an accepted send after a reload. */
export function markQueuedDelivery(
  queue: readonly QueuedMessage[],
  id: number,
  delivery: PendingChatMessage,
  deliveryState: "prepared" | "dispatched" = "dispatched"
): readonly QueuedMessage[] {
  return queue.map((queued) => queued.id === id ? { ...queued, delivery, deliveryState } : queued);
}

/**
 * Parks a message the chat could not send. The flush stops at it rather than
 * retrying into a loop, and the messages behind it keep their place: it is the
 * one at the front, so sending them first would reorder what was typed.
 */
export function failQueued(queue: readonly QueuedMessage[], id: number): readonly QueuedMessage[] {
  return queue.map((queued) => (queued.id === id ? { ...queued, failed: true, attachments: queued.attachments.map(({ generalFileUpload: _upload, storedGeneralFile: _stored, ...attachment }) => attachment) } : queued));
}

export function failQueuedDelivery(queue: readonly QueuedMessage[], deliveryId: string): readonly QueuedMessage[] {
  const message = queue.find(queued => queued.delivery?.deliveryId === deliveryId);
  if (message === undefined) return queue;
  return failQueued(queue.map(queued => queued === message ? withoutQueuedDelivery(queued) : queued), message.id);
}

const queuedDeliveryFailedEvent = "console-queued-delivery-failed";

/** An old sender may fail after a replacement workspace has changed the queue. */
export function failStoredQueuedDelivery(chatKey: string, deliveryId: string): boolean {
  if (typeof window === "undefined") return false;
  const stored = storedQueue(chatKey);
  const current = stored?.value == null ? [] : parseQueue(stored.value, false);
  const failed = failQueuedDelivery(current, deliveryId);
  const saved = stored !== null && (failed === current || keepQueue(chatKey, failed));
  window.dispatchEvent(new window.CustomEvent(queuedDeliveryFailedEvent, { detail: deliveryId }));
  return saved;
}

export function onQueuedDeliveryFailed(listener: (deliveryId: string) => void): () => void {
  const receive = (event: Event) => listener((event as CustomEvent<string>).detail);
  window.addEventListener(queuedDeliveryFailedEvent, receive);
  return () => window.removeEventListener(queuedDeliveryFailedEvent, receive);
}

const queuedDraftRemovedEvent = "console-queued-draft-removed";

/** Cleanup can finish after navigation, when a replacement workspace owns the queue. */
export function removeStoredQueuedDraft(chatKey: string, draftDeliveryId: string): boolean {
  if (typeof window === "undefined") return false;
  const stored = storedQueue(chatKey);
  if (stored === null) return false;
  const current = stored.value === null ? [] : parseQueue(stored.value, false);
  const next = current.filter(message => message.draftDeliveryId !== draftDeliveryId);
  if (next.length !== current.length && !keepQueue(chatKey, next)) return false;
  window.dispatchEvent(new window.CustomEvent(queuedDraftRemovedEvent, { detail: draftDeliveryId }));
  return true;
}

export function onQueuedDraftRemoved(listener: (draftDeliveryId: string) => void): () => void {
  const receive = (event: Event) => listener((event as CustomEvent<string>).detail);
  window.addEventListener(queuedDraftRemovedEvent, receive);
  return () => window.removeEventListener(queuedDraftRemovedEvent, receive);
}

/** Hands a parked message back to the flush, which is what retrying it means. */
export function retryQueued(queue: readonly QueuedMessage[], id: number): readonly QueuedMessage[] {
  return queue.map((queued) => (queued.id === id ? { ...queued, failed: false,
    attachments: queued.attachments.map(({ generalFileUpload: _upload, storedGeneralFile: _stored, ...attachment }) => attachment)
  } : queued));
}

export function beginQueuedEdit(queue: readonly QueuedMessage[], id: number): readonly QueuedMessage[] | null {
  const message = queue.find((message) => message.id === id);
  if (message === undefined || message.delivery !== undefined
    || queue.some((other) => other.id !== id && other.editing === true)) return null;
  return queue.map((message) => message.id === id ? { ...message, editing: true } : message);
}

export function cancelQueuedEdit(queue: readonly QueuedMessage[], id: number): readonly QueuedMessage[] | null {
  const message = queue.find((message) => message.id === id);
  if (message?.editing !== true || message.delivery !== undefined) return null;
  return queue.map((message) => {
    if (message.id !== id) return message;
    const { editing: _editing, ...waiting } = message;
    return waiting;
  });
}

export function updateQueuedEdit(
  queue: readonly QueuedMessage[],
  id: number,
  replacement: { text: string; attachments: readonly ComposerAttachment[] }
): readonly QueuedMessage[] | null {
  const message = queue.find((message) => message.id === id);
  if (message?.editing !== true || message.delivery !== undefined
    || (replacement.text.trim().length === 0 && replacement.attachments.length === 0)) return null;
  return queue.map((message) => {
    if (message.id !== id) return message;
    const { editing: _editing, failed: _failed, ...waiting } = message;
    return { ...waiting, ...replacement };
  });
}

export function pauseQueued(queue: readonly QueuedMessage[]): readonly QueuedMessage[] {
  return queue.map((queued) => ({ ...queued, paused: true }));
}

export function resumeQueued(queue: readonly QueuedMessage[]): readonly QueuedMessage[] {
  return queue.map(({ paused: _paused, ...queued }) => queued);
}

/**
 * A queued message is one the chat has already taken: the box was cleared and
 * its draft removed, so it lives nowhere else. The queue is stored so a reload,
 * or a chat rolling over into a fresh session, does not throw away messages
 * nobody can type again.
 *
 * The name is the chat's eve session, not the key a workspace was opened with:
 * that key is a fresh uuid for a chat that has not been sent yet, so a queue
 * stored under it is one the next mount cannot find.
 */
export function queueStorageKey(chatKey: string): string {
  return `console-queue:${chatKey}`;
}

function storedQueue(chatKey: string): { key: string; value: string | null; references: string[] } | null {
  let key = queueStorageKey(chatKey);
  const seen = new Set<string>();
  const references: string[] = [];
  try {
    while (seen.size < 8 && !seen.has(key)) {
      seen.add(key);
      const value = window.sessionStorage.getItem(key);
      if (value === null || !value.trimStart().startsWith("{")) return { key, value, references };
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed !== "object" || parsed === null || !("queueSource" in parsed)) return { key, value, references };
      if (!("version" in parsed) || parsed.version !== 1 || typeof parsed.queueSource !== "string"
        || !/^[a-zA-Z0-9_:-]{1,256}$/.test(parsed.queueSource)) return null;
      references.push(key);
      key = queueStorageKey(parsed.queueSource);
    }
  } catch {
    return null;
  }
  return null;
}

/** Gives a fresh retry draft its queue without copying attachment bytes. */
export function linkQueueForRetry(from: string, to: string): boolean {
  if (typeof window === "undefined") return false;
  const source = storedQueue(from);
  const target = storedQueue(to);
  if (source === null || target === null) return false;
  if (source.value === null || parseQueue(source.value).length === 0) return true;
  if (source.key === target.key) return true;
  if (target.value !== null) return false;
  try {
    window.sessionStorage.setItem(queueStorageKey(to), JSON.stringify({
      version: 1,
      queueSource: source.key.slice(queueStorageKey("").length)
    }));
    for (const reference of source.references) window.sessionStorage.removeItem(reference);
    return true;
  } catch {
    return false;
  }
}

/**
 * The stored queue, under the first of `keys` that has one. A chat is stored
 * under the session it has now, but it answered to the session it rolled over
 * from until that one existed, so both are worth looking under.
 */
export function readQueue(...keys: readonly (string | undefined)[]): readonly QueuedMessage[] {
  if (typeof window === "undefined") return [];
  for (const key of keys) {
    if (key === undefined) continue;
    const stored = storedQueue(key);
    if (stored === null || stored.value === null) continue;
    const queue = parseQueue(stored.value);
    if (queue.length > 0) return queue;
  }
  return [];
}

export function clearQueue(chatKey: string, retainedKey?: string): void {
  if (typeof window === "undefined") return;
  const stored = storedQueue(chatKey);
  if (stored === null) return;
  const retained = retainedKey === undefined ? null : storedQueue(retainedKey);
  const retainedKeys = new Set(retained === null ? [] : [retained.key, ...retained.references]);
  if (!retainedKeys.has(stored.key)) window.sessionStorage.removeItem(stored.key);
  for (const reference of stored.references) {
    if (!retainedKeys.has(reference)) window.sessionStorage.removeItem(reference);
  }
}

function parseQueue(stored: string, recoverPrepared = true): readonly QueuedMessage[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeQueuedMessage)
      .filter((queued): queued is QueuedMessage => queued !== null)
      .map((queued) => recoverPrepared && queued.deliveryState === "prepared"
        ? withoutQueuedDelivery(queued)
        : queued);
  } catch {
    return [];
  }
}

function withoutQueuedDelivery(queued: QueuedMessage): QueuedMessage {
  const { delivery: _delivery, deliveryState: _deliveryState, ...waiting } = queued;
  return waiting;
}

/**
 * Stored attachments are `data:` urls, so a queue of screenshots can be larger than
 * the origin's storage allows. A write that will not fit says so and leaves
 * whatever was stored before in place: an older, smaller queue is worth more on
 * the next reload than nothing, and a caller moving the queue between two names
 * must not throw the copy it has away for a copy that was never written.
 */
export function keepQueue(chatKey: string, queue: readonly QueuedMessage[]): boolean {
  if (typeof window === "undefined") return false;
  if (queue.some((message) => message.attachments.some((attachment) =>
    attachment.file !== undefined && attachment.storedDriveFile === undefined && !attachment.url.startsWith("data:")
  ))) return false;
  const stored = storedQueue(chatKey);
  if (stored === null) return false;
  try {
    if (queue.length === 0) {
      clearQueue(chatKey);
      return true;
    }
    window.sessionStorage.setItem(stored.key, JSON.stringify(queue.map((message) => ({
      ...message,
      attachments: message.attachments.map(({ filename, mediaType, url, storedGeneralFile, storedDriveFile }) => ({
        filename, mediaType, url,
        ...(storedGeneralFile === undefined ? {} : { storedGeneralFile }),
        ...(storedDriveFile === undefined ? {} : { storedDriveFile })
      })),
      ...(message.delivery === undefined ? {} : { delivery: {
        ...message.delivery,
        attachments: [],
        attachmentSignatures: message.delivery.attachmentSignatures ?? message.delivery.attachments.map(({ filename, mediaType }) => ({ filename, mediaType }))
      } })
    }))));
    return true;
  } catch {
    return false;
  }
}

/** Converts browser File objects to reloadable data URLs before a queue takes ownership. */
export async function persistQueuedAttachments(
  attachments: readonly ComposerAttachment[]
): Promise<ComposerAttachment[]> {
  return await Promise.all(attachments.map(async ({ filename, mediaType, url, file, generalFileUpload, storedGeneralFile, storedDriveFile }) => {
    if (generalFileUpload !== undefined && file !== undefined && file.size > 25 * 1024 * 1024 && storedDriveFile === undefined) {
      return (await persistQueuedAttachments([(await generalFileUpload.promise).attachment]))[0]!;
    }
    if (storedDriveFile !== undefined) return { filename, mediaType, url: "", storedDriveFile };
    if (file === undefined || url.startsWith("data:")) return {
      filename, mediaType, url,
      ...(storedGeneralFile === undefined ? {} : { storedGeneralFile }),
      ...(storedDriveFile === undefined ? {} : { storedDriveFile })
    };
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    const chunkSize = 32_766;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    const storedMediaType = mediaType || file.type || "application/octet-stream";
    return { filename: filename ?? file.name, mediaType: storedMediaType, url: `data:${storedMediaType};base64,${btoa(binary)}`,
      ...(storedGeneralFile === undefined ? {} : { storedGeneralFile }),
      ...(storedDriveFile === undefined ? {} : { storedDriveFile }) };
  }));
}

/**
 * Stores the queue with one message parked, for a chat whose session just died:
 * the workspace is being remounted, so state cannot carry the parking and the
 * stored copy is what the fresh one reads.
 *
 * If the browser cannot persist the complete queue, it must not move the chat
 * to a new session and discard the only copy of its attachments.
 */
export function parkQueued(chatKey: string, queue: readonly QueuedMessage[], id: number): boolean {
  const parked = failQueued(queue, id);
  if (keepQueue(chatKey, parked)) return true;
  return false;
}

function isQueuedMessage(value: unknown): value is QueuedMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    delivery?: unknown;
    deliveryState?: unknown;
    id?: unknown;
    queueId?: unknown;
    text?: unknown;
    attachments?: unknown;
    editing?: unknown;
    paused?: unknown;
    draftDeliveryId?: unknown;
  };
  return typeof candidate.id === "number"
    && (candidate.queueId === undefined || typeof candidate.queueId === "string")
    && typeof candidate.text === "string"
    && Array.isArray(candidate.attachments)
    && (candidate.draftDeliveryId === undefined || typeof candidate.draftDeliveryId === "string")
    && (candidate.editing === undefined || typeof candidate.editing === "boolean")
    && (candidate.paused === undefined || typeof candidate.paused === "boolean")
    && (candidate.delivery === undefined || parsePendingChatMessage(candidate.delivery) !== null)
    && (candidate.deliveryState === undefined
      || candidate.deliveryState === "prepared"
      || candidate.deliveryState === "dispatched")
    && (candidate.deliveryState === undefined || candidate.delivery !== undefined);
}

/** Converts records saved before generic attachments replaced image-only drafts. */
function normalizeQueuedMessage(value: unknown): QueuedMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  const attachments = candidate.attachments ?? candidate.images;
  const delivery = candidate.delivery === undefined
    ? undefined
    : parsePendingChatMessage(candidate.delivery);
  if (candidate.delivery !== undefined && delivery === null) return null;
  const { images: _images, ...withoutLegacyImages } = candidate;
  const normalized = {
    ...withoutLegacyImages,
    attachments,
    ...(delivery === undefined ? {} : { delivery })
  };
  return isQueuedMessage(normalized) ? normalized : null;
}

export interface QueueKeystroke {
  altKey: boolean;
  ctrlKey: boolean;
  key: string;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * Whether a keystroke asks for the draft to wait behind the running turn.
 * Cmd/ctrl+enter queues; plain enter steers the running turn.
 */
export function queuesMessage(event: QueueKeystroke): boolean {
  return event.key === "Enter"
    && !event.altKey
    && !event.shiftKey
    && (event.metaKey || event.ctrlKey);
}

/** Whether a keystroke deliberately interrupts the running turn. */
export function steersMessage(event: QueueKeystroke): boolean {
  return event.key === "Enter"
    && !event.altKey
    && !event.shiftKey
    && !event.metaKey
    && !event.ctrlKey;
}
