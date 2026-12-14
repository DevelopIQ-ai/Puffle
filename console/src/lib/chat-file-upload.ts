import { sendFailureMessage, type ComposerAttachment } from "./eve-chat";

export class ChatFileUploadError extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

export type FileUploadState = "preparing" | "uploading" | "ready" | "failed";
export interface PreparedFile<Stored> {
  readonly attachment: ComposerAttachment;
  readonly stored: Stored;
}
interface Scope { readonly draftKey: string; readonly sessionId?: string }
interface Work<Stored> {
  read(file: File): Promise<string>;
  store(input: Scope & { attachments: readonly ComposerAttachment[]; signal?: AbortSignal; isCurrentScope?: () => boolean }): Promise<Stored[]>;
  discard(input: Scope & { files: readonly Stored[]; signal?: AbortSignal; isCurrentScope?: () => boolean }): Promise<void>;
}
interface Task<Stored> {
  source: File;
  scope: Scope;
  state: FileUploadState;
  error?: string;
  retryable: boolean;
  attachment?: ComposerAttachment;
  result?: PreparedFile<Stored>;
  promise?: Promise<PreparedFile<Stored>>;
  handedOff: boolean;
  selections: Set<string>;
}

function readFile(file: File): Promise<string> {
  // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("Your file could not be read. Try again."));
    reader.readAsDataURL(file);
  });
}

interface Lifecycle<Stored> extends Omit<Work<Stored>, "read"> {
  read?: Work<Stored>["read"];
  validate(file: File): void;
  prepared(attachment: ComposerAttachment, stored: Stored): ComposerAttachment;
  capture(attachment: ComposerAttachment, promise: () => Promise<PreparedFile<Stored>>): ComposerAttachment;
}

/** Shared draft lifecycle; each transport retains its independent bounded lane. */
export function createAttachmentUploadController<Stored extends { readonly id: string }>(initialScope: Scope, lifecycle: Lifecycle<Stored>, isCurrentIdentity: () => boolean = () => true) {
  const work = { read: readFile, ...lifecycle };
  const selections = new Map<string, Task<Stored>>();
  const sources = new WeakMap<File, Task<Stored>>();
  const tasks = new Set<Task<Stored>>();
  const listeners = new Set<() => void>();
  let scope = initialScope;
  let disposed = false;
  const abort = new AbortController();
  const currentIdentity = () => {
    if (!isCurrentIdentity()) abort.abort();
    return !abort.signal.aborted;
  };
  const revokeIfIdentityChanged = () => { if (!isCurrentIdentity()) abort.abort(); };
  // Each transport keeps one active file; its chunk bound stays in its adapter.
  // This lane stays independent of image and native-PDF uploads.
  let uploadTail: Promise<unknown> = Promise.resolve();
  const notify = () => { if (!disposed) for (const listener of listeners) listener(); };
  const cleanup = (task: Task<Stored>) => {
    if (!currentIdentity()) { tasks.delete(task); return; }
    if (task.selections.size > 0) return;
    // Accepted and queued copies hold the File while needed. Keep their retry
    // cache weak so a long chat does not retain every file's original bytes.
    if (task.handedOff) { tasks.delete(task); return; }
    if (task.result === undefined) return;
    const result = task.result;
    task.result = undefined;
    task.promise = undefined;
    sources.delete(task.source);
    tasks.delete(task);
    void work.discard({ ...task.scope, files: [result.stored], signal: abort.signal, isCurrentScope: currentIdentity }).catch(() => undefined);
  };
  const run = (task: Task<Stored>) => {
    task.state = "preparing";
    task.error = undefined;
    task.retryable = true;
    task.scope = scope;
    task.promise = (async () => {
      try {
        work.validate(task.source);
        task.attachment ??= { filename: task.source.name, mediaType: task.source.type || "application/octet-stream",
          url: await work.read(task.source), file: task.source };
        const uploading = uploadTail.then(async () => {
          if (!currentIdentity()) throw new Error("Your account or workspace changed. Select the file again.");
          if (!task.handedOff && (disposed || task.selections.size === 0)) {
            throw new Error("This file selection was removed.");
          }
          task.state = "uploading";
          notify();
          return work.store({ ...task.scope, attachments: [task.attachment!], signal: abort.signal, isCurrentScope: currentIdentity });
        });
        uploadTail = uploading.catch(() => undefined);
        const [stored] = await uploading;
        if (!currentIdentity()) throw new Error("Your account or workspace changed. Select the file again.");
        if (stored === undefined) throw new Error("Your file could not be saved. Try again.");
        task.result = { attachment: work.prepared(task.attachment!, stored), stored };
        task.state = "ready";
        notify();
        const result = task.result;
        cleanup(task);
        return result;
      } catch (cause) {
        task.state = "failed";
        task.error = sendFailureMessage(cause);
        if (cause instanceof ChatFileUploadError) task.retryable = cause.retryable;
        notify();
        throw cause;
      }
    })();
    void task.promise.catch(() => undefined);
    notify();
    return task.promise;
  };
  const remove = (id: string) => {
    const task = selections.get(id);
    selections.delete(id);
    task?.selections.delete(id);
    if (task !== undefined) cleanup(task);
    notify();
  };
  const ensure = (id: string, source: File, attachment?: ComposerAttachment) => {
    if (disposed) return Promise.reject(new Error("This file draft was closed."));
    if (selections.get(id)?.source !== source) remove(id);
    let task = sources.get(source);
    if (task === undefined) {
      task = { source, scope, attachment, state: "preparing", retryable: true, handedOff: false, selections: new Set() };
      sources.set(source, task);
      tasks.add(task);
    }
    tasks.add(task);
    task.selections.add(id);
    selections.set(id, task);
    return task.promise ?? run(task);
  };
  return {
    ensure,
    retry(id: string) {
      const task = selections.get(id);
      if (task === undefined) return Promise.reject(new Error("This file selection was removed."));
      if (task.state !== "failed") return task.promise ?? run(task);
      return task.retryable ? run(task) : task.promise!;
    },
    capture(id: string, source: File, previewUrl: string) {
      const task = selections.get(id);
      if (task === undefined || task.source !== source) return null;
      if (task.state === "failed" && !task.retryable) return { refusal: task.error! };
      const promise = task.state === "failed" ? run(task) : ensure(id, source);
      return { attachment: work.capture({ ...(task.attachment ?? { filename: source.name, mediaType: source.type || "application/octet-stream", url: previewUrl }),
        file: source }, () => { task.handedOff = true; return promise; }) };
    },
    state: (id: string) => selections.get(id)?.state,
    error: (id: string) => selections.get(id)?.error,
    retryable: (id: string) => selections.get(id)?.retryable !== false,
    remove,
    setSession(sessionId: string) { scope = { ...scope, sessionId }; },
    invalidateStored(files: readonly { readonly id: string }[], filesInSubmission: readonly File[] = []) {
      const ids = new Set(files.map((file) => file.id));
      // Detached submissions live only in the weak source cache. Reach those
      // through this submission's Files without retaining every accepted file.
      const rejectedTasks = new Set([...tasks, ...filesInSubmission.flatMap(file => {
        const task = sources.get(file);
        return task === undefined ? [] : [task];
      })]);
      for (const task of rejectedTasks) {
        const discarded = task.result !== undefined && ids.has(task.result.stored.id);
        if (!discarded && !(task.handedOff && task.state === "failed")) continue;
        task.result = undefined;
        // Keep the settled promise while the draft reattaches its selections.
        // Only an explicit capture or Retry starts a fresh attempt.
        task.state = "failed";
        task.error ??= "This upload was discarded. Send again to retry.";
        task.retryable = true;
        task.handedOff = false;
        if (task.attachment !== undefined) {
          const { storedGeneralFile: _stored, generalFileUpload: _upload, ...attachment } = task.attachment;
          task.attachment = attachment;
        }
      }
      notify();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    revokeIfIdentityChanged,
    dispose() {
      disposed = true;
      for (const task of tasks) { task.selections.clear(); cleanup(task); }
      selections.clear();
      listeners.clear();
    }
  };
}
