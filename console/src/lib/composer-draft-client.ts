import { createComposerDraftStore, type ComposerDraftOwner, type ComposerDraftSnapshot } from "./composer-draft-store";

const stores = new WeakMap<IDBFactory, ReturnType<typeof createComposerDraftStore>>();

export function browserComposerDraftStore() {
  const factory = globalThis.indexedDB;
  if (factory === undefined) return undefined;
  let store = stores.get(factory);
  if (store === undefined) {
    store = createComposerDraftStore(factory);
    stores.set(factory, store);
  }
  return store;
}

const namespaceKey = "puffle-composer-draft-tab";

export function composerDraftKey(chatKey: string): string {
  let namespace = window.sessionStorage.getItem(namespaceKey);
  if (namespace === null) {
    namespace = crypto.randomUUID();
    window.sessionStorage.setItem(namespaceKey, namespace);
  }
  return JSON.stringify([namespace, chatKey]);
}

const tabLeases = new WeakMap<Storage, Promise<boolean>>();
const tabLockName = (namespace: string) => `puffle-composer-draft-tab:${namespace}`;

/** A document owns its namespace until it closes, including while in the background. */
export function keepComposerDraftTab(): Promise<boolean> {
  const storage = window.sessionStorage;
  const locks = window.navigator.locks;
  if (locks === undefined) return Promise.resolve(false);
  let lease = tabLeases.get(storage);
  if (lease === undefined) {
    const [namespace] = JSON.parse(composerDraftKey("")) as [string, string];
    lease = new Promise<boolean>((resolve, reject) => {
      const acquire = (namespace: string): void => {
        void locks.request(tabLockName(namespace), { ifAvailable: true }, lock => {
          if (lock === null) {
            const next = crypto.randomUUID();
            try { storage.setItem(namespaceKey, next); }
            catch (cause) { reject(cause); return; }
            acquire(next);
            return;
          }
          resolve(true);
          // The browser releases the lock when this document closes. React
          // remounts must not release it while another composer still uses it.
          return new Promise<void>(() => undefined);
        }).catch(() => resolve(false));
      };
      acquire(namespace);
    });
    tabLeases.set(storage, lease);
  }
  return lease;
}

export async function recoverClosedComposerDraft(owner: ComposerDraftOwner, chatKey: string): Promise<void> {
  const store = browserComposerDraftStore();
  const locks = window.navigator.locks;
  if (store === undefined || locks === undefined) return;
  const target = composerDraftKey(chatKey);
  const current = await store.read(owner, target);
  if (current.draft !== null || current.pending.length > 0) return;
  // An existing text checkpoint takes precedence over a closed tab's draft.
  if (window.sessionStorage.getItem(`console-draft:${chatKey}`)
    || window.sessionStorage.getItem(`console-draft-images:${chatKey}`)
    || window.sessionStorage.getItem(`console-file-draft:${chatKey}`)) return;
  for (const candidate of await store.listUnsent(owner, chatKey)) {
    if (candidate.key === target) continue;
    const [namespace] = JSON.parse(candidate.key) as [string, string];
    const taken = await locks.request(tabLockName(namespace), { ifAvailable: true }, lock => {
      if (lock === null) return false;
      return store.takeUnsent(owner, candidate.key, target, candidate.revision);
    });
    if (taken) return;
  }
}

export async function moveComposerDraft(owner: ComposerDraftOwner, from: string, to: string): Promise<void> {
  const store = browserComposerDraftStore();
  if (store === undefined) return;
  const fromKey = unsavedKey(owner, composerDraftKey(from));
  const toKey = unsavedKey(owner, composerDraftKey(to));
  if (fromKey === toKey) return;
  const source = unsaved.get(fromKey);
  const target = unsaved.get(toKey);
  if (source !== undefined && target !== undefined && source.revision !== target.revision) {
    throw new Error("Draft conflict: both chats have unsaved edits.");
  }
  await store.move(owner, composerDraftKey(from), composerDraftKey(to));
  const latest = unsaved.get(fromKey);
  const currentTarget = unsaved.get(toKey);
  if (latest !== undefined && currentTarget !== undefined && latest.revision !== currentTarget.revision) {
    throw new Error("Draft conflict: the destination gained newer unsaved edits.");
  }
  if (latest !== undefined) unsaved.set(toKey, latest);
  unsaved.delete(fromKey);
  redirects.set(fromKey, toKey);
}

const unsaved = new Map<string, ComposerDraftSnapshot>();
const redirects = new Map<string, string>();
let pendingWork = 0;
const guardedWindows = new WeakSet<Window>();
function guardDraftWork(): void {
  if (typeof window === "undefined" || guardedWindows.has(window)) return;
  guardedWindows.add(window);
  window.addEventListener("beforeunload", event => {
    if (unsaved.size === 0 && pendingWork === 0) return;
    event.preventDefault();
    event.returnValue = "";
  });
}
function unsavedKey(owner: ComposerDraftOwner, key: string): string {
  if (!owner.orgId || !owner.userId) throw new Error("A verified member is required for draft recovery.");
  let result = JSON.stringify([owner.orgId, owner.userId, key]);
  const visited = new Set<string>();
  while (redirects.has(result)) {
    if (visited.has(result)) throw new Error("Your draft has an invalid chat link.");
    visited.add(result);
    result = redirects.get(result)!;
  }
  return result;
}
export function readUnsavedComposerDraft(owner: ComposerDraftOwner, key: string) {
  return unsaved.get(unsavedKey(owner, key));
}
export function rememberUnsavedComposerDraft(owner: ComposerDraftOwner, key: string, snapshot: ComposerDraftSnapshot): void {
  guardDraftWork();
  unsaved.set(unsavedKey(owner, key), snapshot);
}
export function forgetUnsavedComposerDraft(owner: ComposerDraftOwner, key: string, revision: string): void {
  const identity = unsavedKey(owner, key);
  if (unsaved.get(identity)?.revision === revision) unsaved.delete(identity);
}
export function trackComposerDraftWork<T>(work: Promise<T>): Promise<T> {
  guardDraftWork();
  pendingWork += 1;
  return work.finally(() => { pendingWork -= 1; });
}

/** Converts only files the selected model's existing inline transport needs. */
export async function composerDraftAttachments(files: readonly File[], inline: (mediaType: string) => boolean) {
  return Promise.all(files.map(async file => ({
    filename: file.name, mediaType: file.type || "application/octet-stream", file,
    url: inline(file.type) ? await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Your saved file could not be read."));
      reader.onerror = () => reject(reader.error ?? new Error("Your saved file could not be read."));
      reader.readAsDataURL(file);
    }) : ""
  })));
}
