import { fitImagesForModel } from "./image-fit";
import {
  ChatImageUploadError,
  imageUploadRetryable,
  sendFailureMessage,
  storeChatImageAttachment,
  type ComposerAttachment
} from "./eve-chat";
import type { StoredChatImageAttachment } from "./chat-image-attachments";

export type ImageUploadState = "preparing" | "uploading" | "ready" | "failed";

/**
 * The chat one controller's work may ever publish into: the composer draft key
 * before the first turn is accepted, then the durable Eve session id. Nothing
 * in-flight may cross into another scope.
 */
export interface ImageUploadScope {
  readonly draftKey: string;
  readonly sessionId?: string;
}

/** One selection's finished work: the fitted attachment and its stored reference. */
export interface PreparedChatImage {
  readonly selectionId: string;
  readonly attachment: ComposerAttachment;
  readonly stored: StoredChatImageAttachment;
}

export interface ChatImageUploadController {
  /** Prepares and uploads one selection once; repeated calls share that work. */
  ensure(selectionId: string, source: File): Promise<PreparedChatImage>;
  /** Re-runs a failed entry, only for failures a retry could fix. */
  retry(selectionId: string): Promise<PreparedChatImage>;
  state(selectionId: string): ImageUploadState | undefined;
  error(selectionId: string): string | undefined;
  /** The fitted attachment once preparation has produced it, undefined earlier. */
  prepared(selectionId: string): ComposerAttachment | undefined;
  /** The finished work of a ready entry, for a send capturing it without an await. */
  ready(selectionId: string): PreparedChatImage | undefined;
  /** Whether a failed entry may show a retry action at all. */
  retryable(selectionId: string): boolean;
  /** Binds new work to the accepted session after first-chat promotion. */
  setSession(sessionId: string): void;
  /**
   * This scope's stored uploads were discarded remotely: reuse must post the
   * prepared bytes again rather than referencing deleted rows.
   */
  invalidateStored(): void;
  subscribe(listener: () => void): () => void;
  remove(selectionId: string): void;
  /** Ends this scope: in-flight work settles nowhere and reuse stops. */
  dispose(): void;
}

interface ChatImageUploadDeps {
  readonly fit: (source: File) => Promise<File | null>;
  readonly dataUrl: (file: File) => Promise<string>;
  readonly upload: (input: {
    readonly attachment: ComposerAttachment;
    readonly draftKey: string;
    readonly sessionId?: string;
  }) => Promise<StoredChatImageAttachment>;
}

type Entry = {
  generation: number;
  state: ImageUploadState;
  error?: string;
  retryable: boolean;
  source?: File;
  /** The fitted attachment, kept so a retried upload skips preparing again. */
  attachment?: ComposerAttachment;
  promise?: Promise<PreparedChatImage>;
};

const IMAGE_UNPREPARED_MESSAGE = "Your image could not be prepared for this chat. Try again.";

function fileToDataUrl(file: File): Promise<string> {
  if (typeof FileReader !== "function") {
    return Promise.reject(new Error("This browser cannot read the selected image."));
  }
  // FileReader is callback-based, so a promise wrapper is the only way.
  // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("This browser cannot read the selected image."));
    reader.readAsDataURL(file);
  });
}

const DEFAULT_DEPS: ChatImageUploadDeps = {
  fit: async (source) => (await fitImagesForModel([source]))[0] ?? null,
  dataUrl: fileToDataUrl,
  upload: storeChatImageAttachment
};

/**
 * Owns the per-selection prepare and upload lifecycle for one chat's composer.
 * Independent of React so a deferred-promise test can drive every race:
 * concurrent `ensure` calls coalesce, a different source under the same
 * selection id invalidates the older generation, and completed results are
 * kept by prepared data url so a refused send restoring the same image reuses
 * its stored upload instead of posting again. Reuse never crosses `dispose`:
 * draft cleanup, rejection and scope changes end it.
 */
export function createChatImageUploadController(
  scope: ImageUploadScope,
  deps: Partial<ChatImageUploadDeps> = {}
): ChatImageUploadController {
  const work = { ...DEFAULT_DEPS, ...deps };
  const entries = new Map<string, Entry>();
  /**
   * Uploads keyed by prepared data url, held as promises: identical bytes in
   * this scope coalesce onto one request, in flight and completed alike. A
   * failed upload drops out so a later retry posts again.
   */
  const uploadsByUrl = new Map<string, Promise<StoredChatImageAttachment>>();
  /**
   * Prepared attachments keyed by the File they came from, original and fitted
   * alike: a refused send restores the exact same File objects, so re-adding
   * them skips the resize instead of re-encoding what already ran.
   */
  const preparedBySource = new WeakMap<File, ComposerAttachment>();
  const listeners = new Set<() => void>();
  const readyResults = new Map<string, PreparedChatImage>();
  let liveScope = scope;
  let disposed = false;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const publish = (selectionId: string, entry: Entry, generation: number, next: {
    readonly state: ImageUploadState;
    readonly error?: string;
    readonly retryable?: boolean;
  }): void => {
    if (disposed || entries.get(selectionId) !== entry || entry.generation !== generation) return;
    entry.state = next.state;
    entry.error = next.error;
    if (next.retryable !== undefined) entry.retryable = next.retryable;
    notify();
  };

  const run = (selectionId: string, entry: Entry, generation: number): Promise<PreparedChatImage> => {
    const promise = (async (): Promise<PreparedChatImage> => {
      try {
        let attachment = entry.attachment ?? (entry.source === undefined ? undefined : preparedBySource.get(entry.source));
        if (attachment === undefined) {
          const source = entry.source;
          if (source === undefined) throw new Error(IMAGE_UNPREPARED_MESSAGE);
          const fitted = await work.fit(source);
          // An image no browser-side fitting can salvage fails the same way on
          // every attempt, so it is classified like the server's own refusal.
          if (fitted === null) throw new ChatImageUploadError("invalid_attachments", IMAGE_UNPREPARED_MESSAGE);
          const url = await work.dataUrl(fitted);
          attachment = { filename: fitted.name, mediaType: fitted.type, url, file: source };
          preparedBySource.set(source, attachment);
          preparedBySource.set(fitted, attachment);
          entry.attachment = attachment;
        }
        if (disposed || entries.get(selectionId) !== entry || entry.generation !== generation) {
          // Superseded work keeps running to completion so a removal can never
          // resurrect the chip, but its result publishes nothing.
          throw new Error(IMAGE_UNPREPARED_MESSAGE);
        }
        let uploading = uploadsByUrl.get(attachment.url);
        if (uploading === undefined) {
          publish(selectionId, entry, generation, { state: "uploading" });
          uploading = work.upload({
            attachment,
            draftKey: liveScope.draftKey,
            ...(liveScope.sessionId === undefined ? {} : { sessionId: liveScope.sessionId })
          });
          uploadsByUrl.set(attachment.url, uploading);
          // Stored bytes stay reusable inside this scope even when this
          // selection moved on: the same prepared bytes address the same image.
          void uploading.catch(() => uploadsByUrl.delete(attachment.url));
        }
        const stored = await uploading;
        if (disposed || entries.get(selectionId) !== entry || entry.generation !== generation) {
          throw new Error(IMAGE_UNPREPARED_MESSAGE);
        }
        const result: PreparedChatImage = { selectionId, attachment, stored };
        readyResults.set(selectionId, result);
        publish(selectionId, entry, generation, { state: "ready" });
        return result;
      } catch (cause) {
        if (!disposed && entries.get(selectionId) === entry && entry.generation === generation) {
          publish(selectionId, entry, generation, {
            state: "failed",
            error: sendFailureMessage(cause),
            retryable: imageUploadRetryable(cause)
          });
        }
        throw cause;
      }
    })();
    // In-flight work may outlive its chip or scope; it must never surface as
    // an unhandled rejection when nobody is left to await it.
    promise.catch(() => undefined);
    return promise;
  };

  return {
    ensure(selectionId, source) {
      const existing = entries.get(selectionId);
      if (existing?.promise !== undefined && existing.source === source) return existing.promise;
      const generation = (existing?.generation ?? 0) + 1;
      const entry: Entry = { generation, state: "preparing", retryable: true, source };
      if (!disposed) {
        entries.set(selectionId, entry);
        readyResults.delete(selectionId);
        entry.promise = run(selectionId, entry, generation);
        notify();
      } else {
        entry.promise = Promise.reject(new Error(IMAGE_UNPREPARED_MESSAGE));
        entry.promise.catch(() => undefined);
      }
      return entry.promise;
    },
    retry(selectionId) {
      const entry = entries.get(selectionId);
      if (entry === undefined) return Promise.reject(new Error(IMAGE_UNPREPARED_MESSAGE));
      if (entry.promise !== undefined && entry.state !== "failed") return entry.promise;
      const generation = entry.generation + 1;
      entry.generation = generation;
      entry.state = "preparing";
      entry.error = undefined;
      entry.retryable = true;
      readyResults.delete(selectionId);
      if (!disposed) {
        entry.promise = run(selectionId, entry, generation);
        notify();
      } else {
        entry.promise = Promise.reject(new Error(IMAGE_UNPREPARED_MESSAGE));
        entry.promise.catch(() => undefined);
      }
      return entry.promise;
    },
    state: (selectionId) => entries.get(selectionId)?.state,
    error: (selectionId) => entries.get(selectionId)?.error,
    prepared: (selectionId) => entries.get(selectionId)?.attachment,
    ready: (selectionId) => entries.get(selectionId)?.state === "ready"
      ? readyResults.get(selectionId)
      : undefined,
    retryable: (selectionId) => entries.get(selectionId)?.retryable !== false,
    setSession(sessionId) {
      liveScope = { ...liveScope, sessionId };
    },
    invalidateStored() {
      // Prepared attachments survive: the bytes are still worth re-posting,
      // only the remote references are dead. Ready entries lose their settled
      // promise so a later ensure starts a fresh generation rather than
      // resolving to a deleted upload.
      uploadsByUrl.clear();
      readyResults.clear();
      for (const entry of entries.values()) {
        if (entry.state !== "ready") continue;
        entry.state = "uploading";
        entry.promise = undefined;
        entry.retryable = true;
      }
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    remove(selectionId) {
      const removed = entries.delete(selectionId);
      readyResults.delete(selectionId);
      if (removed) notify();
    },
    dispose() {
      disposed = true;
      entries.clear();
      uploadsByUrl.clear();
      readyResults.clear();
      notify();
    }
  };
}
