export interface ComposerDraftOwner {
  readonly orgId: string;
  readonly userId: string;
}

export interface ComposerDraftSnapshot {
  readonly revision: string;
  readonly text: string;
  readonly dispatchedText?: string;
  readonly files: readonly File[];
}

export interface ComposerDraftState {
  readonly exists: boolean;
  readonly draft: ComposerDraftSnapshot | null;
  readonly pending: readonly {
    readonly deliveryId: string;
    readonly status: "preparing" | "queuing" | "pending" | "rejected";
    readonly snapshot: ComposerDraftSnapshot;
  }[];
}

interface StoredSnapshot extends Omit<ComposerDraftSnapshot, "files"> {
  files: { name: string; type: string; lastModified: number; blob: Blob }[];
}
interface StoredState {
  version: 1;
  draft: StoredSnapshot | null;
  pending: { deliveryId: string; status: "preparing" | "queuing" | "pending" | "rejected"; snapshot: StoredSnapshot }[];
  deliveryKeys?: string[];
  redirectTo?: string;
  recoverable?: boolean;
  savedAt?: number;
}

const empty = (): StoredState => ({ version: 1, draft: null, pending: [] });

function storageKey(owner: ComposerDraftOwner, draftKey: string): string {
  if (!owner.orgId || !owner.userId || !draftKey) throw new Error("A verified organization and member are required for draft storage.");
  return JSON.stringify([owner.orgId, owner.userId, draftKey]);
}

function indexDeliveries(owner: ComposerDraftOwner, state: StoredState): StoredState {
  return { ...state, deliveryKeys: state.pending.map(pending => storageKey(owner, pending.deliveryId)) };
}

function storedSnapshot(snapshot: ComposerDraftSnapshot): StoredSnapshot {
  if (!snapshot.revision) throw new Error("A draft revision is required.");
  return { revision: snapshot.revision, text: snapshot.text,
    ...(snapshot.dispatchedText === undefined ? {} : { dispatchedText: snapshot.dispatchedText }),
    files: snapshot.files.map(file => ({
    name: file.name, type: file.type, lastModified: file.lastModified,
    blob: file.slice(0, file.size, file.type)
  })) };
}

function loadedSnapshot(snapshot: StoredSnapshot): ComposerDraftSnapshot {
  return { revision: snapshot.revision, text: snapshot.text,
    ...(snapshot.dispatchedText === undefined ? {} : { dispatchedText: snapshot.dispatchedText }),
    files: snapshot.files.map(file =>
    new File([file.blob], file.name, { type: file.type, lastModified: file.lastModified })
  ) };
}

function storedState(value: unknown): StoredState {
  if (value === undefined) return empty();
  if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1
    || !("draft" in value) || !("pending" in value) || !Array.isArray(value.pending)) {
    throw new Error("Your saved draft could not be read.");
  }
  const validSnapshot = (snapshot: unknown): snapshot is StoredSnapshot => {
    if (typeof snapshot !== "object" || snapshot === null || !("revision" in snapshot)
      || typeof snapshot.revision !== "string" || !("text" in snapshot) || typeof snapshot.text !== "string"
      || ("dispatchedText" in snapshot && typeof snapshot.dispatchedText !== "string")
      || !("files" in snapshot) || !Array.isArray(snapshot.files)) return false;
    return snapshot.files.every(file => typeof file === "object" && file !== null
      && typeof file.name === "string" && typeof file.type === "string"
      && typeof file.lastModified === "number" && file.blob instanceof Blob);
  };
  if ((value.draft !== null && !validSnapshot(value.draft)) || !value.pending.every(pending =>
    typeof pending === "object" && pending !== null && typeof pending.deliveryId === "string"
    && (pending.status === "preparing" || pending.status === "queuing" || pending.status === "pending" || pending.status === "rejected") && validSnapshot(pending.snapshot)
  )) throw new Error("Your saved draft could not be read.");
  return value as StoredState;
}

function loadedState(state: StoredState, exists: boolean): ComposerDraftState {
  return { exists, draft: state.draft === null ? null : loadedSnapshot(state.draft),
    pending: state.pending.map(pending => ({ ...pending, snapshot: loadedSnapshot(pending.snapshot) })) };
}

function follow(store: IDBObjectStore, owner: ComposerDraftOwner, draftKey: string,
  done: (state: StoredState, key: string, exists: boolean, draftKey: string) => void,
  fail: (cause: unknown) => void, visited = new Set<string>()): void {
  const key = storageKey(owner, draftKey);
  if (visited.has(key)) { fail(new Error("Your saved draft has an invalid chat link.")); return; }
  visited.add(key);
  const request = store.get(key);
  request.onsuccess = () => {
    try {
      const state = storedState(request.result);
      if (state.redirectTo !== undefined) {
        if (typeof state.redirectTo !== "string") throw new Error("Your saved draft has an invalid chat link.");
        follow(store, owner, state.redirectTo, done, fail, visited);
      } else done(state, key, request.result !== undefined, draftKey);
    } catch (cause) { fail(cause); }
  };
}

/** Original browser bytes and delivery ownership, scoped to the verified member. */
export function createComposerDraftStore(factory: IDBFactory | undefined = globalThis.indexedDB, name = "puffle-composer-drafts") {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => {
    if (factory === undefined) return Promise.reject(new Error("Your browser cannot save draft files."));
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, 1);
      let blocked = false;
      request.onupgradeneeded = () => request.result.createObjectStore("drafts")
        .createIndex("deliveries", "deliveryKeys", { multiEntry: true, unique: true });
      request.onblocked = () => { blocked = true; reject(new Error("Close another Puffle tab to finish opening draft storage.")); };
      request.onerror = () => { opened = undefined; reject(request.error ?? new Error("Draft storage could not open.")); };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); opened = undefined; return; }
        db.onversionchange = () => { db.close(); opened = undefined; };
        resolve(db);
      };
    });
    return opened;
  };

  const change = async <Result>(owner: ComposerDraftOwner, draftKey: string,
    update: (state: StoredState) => { value: Result; changed: boolean }): Promise<Result> => {
    storageKey(owner, draftKey);
    const db = await open();
    return new Promise<Result>((resolve, reject) => {
      const transaction = db.transaction("drafts", "readwrite");
      const store = transaction.objectStore("drafts");
      let result: Result;
      let failure: unknown;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your draft could not be saved."));
      follow(store, owner, draftKey, (state, resolvedKey) => {
        try {
          const updated = update(state);
          result = updated.value;
          if (updated.changed) store.put(indexDeliveries(owner, state), resolvedKey);
        } catch (cause) { failure = cause; transaction.abort(); }
      }, cause => { failure = cause; transaction.abort(); });
    });
  };

  return {
    async read(owner: ComposerDraftOwner, draftKey: string): Promise<ComposerDraftState> {
      storageKey(owner, draftKey);
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction("drafts", "readonly");
        let result: ComposerDraftState;
        let failure: unknown;
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your saved draft could not be read."));
        transaction.oncomplete = () => resolve(result);
        follow(transaction.objectStore("drafts"), owner, draftKey, (state, _key, exists) => {
          result = loadedState(state, exists);
        }, cause => { failure = cause; transaction.abort(); });
      });
    },
    write(owner: ComposerDraftOwner, draftKey: string, snapshot: ComposerDraftSnapshot,
      options: { readonly expectedRevision?: string | null; readonly recoverable?: boolean } = {}): Promise<void> {
      return change(owner, draftKey, state => {
        if (options.expectedRevision !== undefined && (state.draft?.revision ?? null) !== options.expectedRevision) {
          throw new Error("Draft conflict: a newer draft is already saved.");
        }
        state.draft = storedSnapshot(snapshot);
        state.savedAt = Date.now();
        state.recoverable = options.recoverable === true;
        return { value: undefined, changed: true };
      });
    },
    async listUnsent(owner: ComposerDraftOwner, chatKey: string): Promise<{ key: string; revision: string; savedAt: number }[]> {
      storageKey(owner, chatKey);
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction("drafts", "readonly");
        const store = transaction.objectStore("drafts");
        const result: { key: string; revision: string; savedAt: number }[] = [];
        let failure: unknown;
        transaction.oncomplete = () => resolve(result.sort((a, b) => b.savedAt - a.savedAt));
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your saved drafts could not be read."));
        // Limit key discovery to this verified member. Other chats' file blobs
        // stay unloaded while matching this chat's tab namespaces.
        const prefix = `${JSON.stringify([owner.orgId, owner.userId]).slice(0, -1)},`;
        const cursor = store.openKeyCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (entry === null) return;
          try {
            const [orgId, userId, key] = JSON.parse(String(entry.key));
            if (orgId === owner.orgId && userId === owner.userId && typeof key === "string") {
              const parts: unknown = JSON.parse(key);
              if (Array.isArray(parts) && parts.length === 2 && parts[1] === chatKey) {
                const request = store.get(entry.key);
                request.onsuccess = () => {
                  try {
                    const state = storedState(request.result);
                    if (state.recoverable === true && state.redirectTo === undefined && state.pending.length === 0 && state.draft !== null) {
                      result.push({ key, revision: state.draft.revision, savedAt: state.savedAt ?? 0 });
                    }
                  } catch (cause) { failure = cause; transaction.abort(); }
                };
              }
            }
          } catch { /* Legacy keys without a tab namespace cannot be adopted. */ }
          entry.continue();
        };
      });
    },
    async takeUnsent(owner: ComposerDraftOwner, from: string, to: string, revision: string): Promise<boolean> {
      const sourceKey = storageKey(owner, from);
      storageKey(owner, to);
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction("drafts", "readwrite");
        const store = transaction.objectStore("drafts");
        let taken = false;
        let failure: unknown;
        transaction.oncomplete = () => resolve(taken);
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your saved draft could not be restored."));
        const fail = (cause: unknown) => { failure = cause; transaction.abort(); };
        const source = store.get(sourceKey);
        source.onsuccess = () => {
          try {
            const state = storedState(source.result);
            if (state.recoverable !== true || state.redirectTo !== undefined || state.pending.length > 0 || state.draft?.revision !== revision) return;
            follow(store, owner, to, (target, targetKey) => {
              if (targetKey === sourceKey || target.draft !== null || target.pending.length > 0) return;
              target.draft = state.draft;
              target.recoverable = true;
              target.savedAt = state.savedAt;
              store.put(indexDeliveries(owner, target), targetKey);
              // This document has closed, so its namespace must not keep an
              // alias that could later edit the new tab's independent draft.
              store.put(empty(), sourceKey);
              taken = true;
            }, fail);
          } catch (cause) { fail(cause); }
        };
      });
    },
    claim(owner: ComposerDraftOwner, draftKey: string, deliveryId: string, snapshot: ComposerDraftSnapshot,
      options: { readonly consumeRevision?: string | null; readonly preparing?: boolean; readonly queued?: boolean } = {}): Promise<void> {
      return change(owner, draftKey, state => {
        if (!deliveryId) throw new Error("A delivery identity is required.");
        const prior = state.pending.find(pending => pending.deliveryId === deliveryId);
        if (prior !== undefined) {
          if (prior.snapshot.revision !== snapshot.revision) throw new Error("Delivery conflict: this message already owns another draft.");
          if (prior.status !== "rejected") return { value: undefined, changed: false };
        }
        if (options.consumeRevision !== undefined && (state.draft?.revision ?? null) !== options.consumeRevision) {
          throw new Error("Draft conflict: a newer draft is already saved.");
        }
        state.pending = state.pending.filter(pending => pending.status !== "rejected" || pending.snapshot.revision !== snapshot.revision);
        state.pending.push({ deliveryId, status: options.queued ? "queuing" : options.preparing ? "preparing" : "pending", snapshot: storedSnapshot(snapshot) });
        if (state.draft?.revision === snapshot.revision || options.consumeRevision !== undefined) state.draft = null;
        return { value: undefined, changed: true };
      });
    },
    recover(owner: ComposerDraftOwner, draftKey: string, queuedDeliveryIds: () => readonly string[] = () => []): Promise<void> {
      return change(owner, draftKey, state => {
        // Read receipts while holding the draft transaction, not before it opens.
        const queued = queuedDeliveryIds();
        // Only pre-dispatch claims are retryable without reconciling delivery.
        const interrupted = state.pending.filter(pending => pending.status === "preparing" || pending.status === "queuing");
        for (const pending of interrupted) {
          if (pending.status === "queuing" && queued.includes(pending.deliveryId)) {
            state.pending = state.pending.filter(candidate => candidate !== pending);
          } else if (state.draft !== null && state.draft.revision !== pending.snapshot.revision) {
            pending.status = "rejected";
          } else {
            state.draft = pending.snapshot;
            state.pending = state.pending.filter(candidate => candidate !== pending);
          }
        }
        return { value: undefined, changed: interrupted.length > 0 };
      });
    },
    markDispatched(owner: ComposerDraftOwner, draftKey: string, deliveryId: string): Promise<void> {
      return change(owner, draftKey, state => {
        const pending = state.pending.find(pending => pending.deliveryId === deliveryId);
        if (pending === undefined || pending.status === "rejected") throw new Error("This file draft was recovered before it could be sent. Try sending the recovered message.");
        const changed = pending.status === "preparing";
        if (changed) pending.status = "pending";
        return { value: undefined, changed };
      });
    },
    async settle(owner: ComposerDraftOwner, deliveryId: string, outcome: "accepted" | "rejected"): Promise<void> {
      const deliveryKey = storageKey(owner, deliveryId);
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction("drafts", "readwrite");
        const store = transaction.objectStore("drafts");
        const request = store.index("deliveries").openCursor(deliveryKey);
        let failure: unknown;
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your draft receipt could not be saved."));
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor === null) return;
          try {
            const state = storedState(cursor.value);
            const pending = state.pending.find(pending => pending.deliveryId === deliveryId);
            if (pending === undefined) throw new Error("Your saved draft receipt could not be read.");
            if (outcome === "rejected" && state.draft !== null && state.draft.revision !== pending.snapshot.revision) {
              pending.status = "rejected";
            } else {
              if (outcome === "rejected") state.draft = pending.snapshot;
              state.pending = state.pending.filter(pending => pending.deliveryId !== deliveryId);
            }
            cursor.update(indexDeliveries(owner, state));
          } catch (cause) { failure = cause; transaction.abort(); }
        };
      });
    },
    clear(owner: ComposerDraftOwner, draftKey: string, revision: string): Promise<boolean> {
      return change(owner, draftKey, state => {
        if (state.draft?.revision !== revision) return { value: false, changed: false };
        state.draft = null;
        return { value: true, changed: true };
      });
    },
    async move(owner: ComposerDraftOwner, from: string, to: string): Promise<void> {
      storageKey(owner, from);
      storageKey(owner, to);
      if (from === to) return;
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction("drafts", "readwrite");
        const store = transaction.objectStore("drafts");
        let failure: unknown;
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Your draft could not be moved."));
        const fail = (cause: unknown) => { failure = cause; transaction.abort(); };
        follow(store, owner, from, (fromState, sourceKey) => {
          follow(store, owner, to, (toState, targetKey, targetExists, targetDraftKey) => {
            try {
              if (sourceKey === targetKey) return;
              if (fromState.draft !== null && toState.draft !== null && fromState.draft.revision !== toState.draft.revision) {
                throw new Error("Draft conflict: the destination already has an unsent message.");
              }
              for (const pending of fromState.pending) {
                const prior = toState.pending.find(candidate => candidate.deliveryId === pending.deliveryId);
                if (prior !== undefined && prior.snapshot.revision !== pending.snapshot.revision) {
                  throw new Error("Delivery conflict: the destination already owns another message.");
                }
                if (prior === undefined) toState.pending.push(pending);
              }
              if (toState.draft === null && fromState.draft !== null) {
                toState.draft = fromState.draft;
                toState.recoverable = fromState.recoverable;
                toState.savedAt = fromState.savedAt;
              }
              store.put({ ...empty(), redirectTo: targetDraftKey }, sourceKey);
              if (targetExists || fromState.draft !== null || fromState.pending.length > 0) {
                store.put(indexDeliveries(owner, toState), targetKey);
              }
            } catch (cause) { fail(cause); }
          }, fail);
        }, fail);
      });
    },
    async close(): Promise<void> {
      if (opened === undefined) return;
      const db = await opened;
      opened = undefined;
      db.close();
    }
  };
}
