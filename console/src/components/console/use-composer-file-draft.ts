"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { browserComposerDraftStore, composerDraftKey, keepComposerDraftTab, recoverClosedComposerDraft, moveComposerDraft, readUnsavedComposerDraft, rememberUnsavedComposerDraft, forgetUnsavedComposerDraft, trackComposerDraftWork } from "@/lib/composer-draft-client";
import type { ComposerDraftOwner, ComposerDraftSnapshot, ComposerDraftState } from "@/lib/composer-draft-store";
import { readQueue } from "@/lib/message-queue";
import { getChatAgentInvocation } from "@/lib/console-api";

function recoverableRequests(pending: ComposerDraftState["pending"]) {
  return pending.filter(item => item.status === "rejected"
    || (item.status === "pending" && (item.deliveryId.startsWith("agent-mention:")
      || item.deliveryId.startsWith("agent-edit-confirmation:"))));
}

export interface ComposerFileDraft {
  readonly identity: string;
  readonly composerIdentity: string;
  readonly restoring: boolean;
  readonly exists: boolean;
  readonly initial: ComposerDraftSnapshot | null;
  readonly error: string | null;
  readonly canRetrySave: boolean;
  readonly retrySave: () => void;
  readonly rejected: ComposerDraftState["pending"];
  readonly onChange: (text: string, files: readonly File[], clearingSubmission?: boolean) => void;
  readonly capture: (text?: string, files?: readonly File[]) => ComposerDraftSnapshot | undefined;
  readonly claim: (deliveryId: string, snapshot: ComposerDraftSnapshot, options?: { readonly queued?: boolean }) => Promise<void>;
  readonly markDispatched: (deliveryId: string) => Promise<void>;
  readonly settle: (deliveryId: string, outcome: "accepted" | "rejected" | "uncertain") => Promise<void>;
}

/** Serializes draft ownership changes while typing and file previews stay synchronous. */
export function useComposerFileDraft(owner: ComposerDraftOwner | undefined, draftKey: string, originKey = draftKey, continuedFrom?: string): ComposerFileDraft | undefined {
  const store = browserComposerDraftStore();
  const orgId = owner?.orgId;
  const userId = owner?.userId;
  const identity = JSON.stringify([orgId, userId, draftKey]);
  const composerIdentity = JSON.stringify([orgId, userId, originKey]);
  const state = useMemo(() => ({
    ready: false, active: false, recoverable: false,
    expected: null as string | null,
    latest: null as ComposerDraftSnapshot | null, submittedRevision: null as string | null,
    tail: Promise.resolve(), key: "",
    saveQueued: false, pendingSave: undefined as ComposerDraftSnapshot | undefined
  }), [identity]);
  const visibleState = useRef(state);
  visibleState.current = state;
  const previous = useRef<{ orgId?: string; userId?: string; originKey: string; draftKey: string; state: typeof state } | null>(null);
  const [loaded, setLoaded] = useState<{ identity: string; exists: boolean; initial: ComposerDraftSnapshot | null } | null>(null);
  const [rejected, setRejected] = useState<{ identity: string; items: ComposerDraftState["pending"] } | null>(null);
  const [failure, setFailure] = useState<{ identity: string; message: string } | null>(null);
  const enabled = store !== undefined && orgId !== undefined && userId !== undefined;

  useEffect(() => {
    if (!enabled || store === undefined || orgId === undefined || userId === undefined) return;
    let cancelled = false;
    const prior = previous.current;
    previous.current = { orgId, userId, originKey, draftKey, state };
    const renaming = prior !== null && prior.state !== state && prior.originKey === originKey
      && prior.orgId === orgId && prior.userId === userId;
    if (renaming) prior.state.ready = false;
    const handoff = renaming ? prior.state.tail.then(async () => {
      await moveComposerDraft({ orgId, userId }, prior.draftKey, draftKey);
    }) : Promise.resolve();
    if (renaming) prior.state.tail = handoff.catch(() => undefined);
    const opening = (async () => {
      state.recoverable = await keepComposerDraftTab();
      await handoff;
      state.key = composerDraftKey(draftKey);
      if (state.recoverable) await recoverClosedComposerDraft({ orgId, userId }, draftKey);
      await store.recover({ orgId, userId }, state.key, () => readQueue(draftKey, continuedFrom, originKey)
        .flatMap(item => item.draftDeliveryId === undefined ? [] : [item.draftDeliveryId]));
      let saved = await store.read({ orgId, userId }, state.key);
      for (const pending of saved.pending) {
        if (pending.status !== "pending" || !pending.deliveryId.startsWith("agent-mention:")) continue;
        try {
          const invocation = await getChatAgentInvocation(draftKey, pending.deliveryId.slice("agent-mention:".length));
          if (invocation !== null) await store.settle({ orgId, userId }, pending.deliveryId, "accepted");
        } catch { /* An uncertain request stays visible for an explicit, same-id retry. */ }
      }
      saved = await store.read({ orgId, userId }, state.key);
      if (cancelled) return;
      setRejected({ identity, items: recoverableRequests(saved.pending) });
      state.active = saved.exists;
      state.expected = saved.draft?.revision ?? null;
      const held = readUnsavedComposerDraft({ orgId, userId }, state.key);
      // Keep a legacy text checkpoint's live edit during the first handoff.
      const cleared = prior?.state.latest?.text === "" && prior.state.latest.files.length === 0;
      const carried = renaming && prior !== null && (!prior.state.active || cleared) ? prior.state.latest : null;
      const initial = held ?? saved.draft ?? carried;
      state.latest = initial;
      state.active ||= held !== undefined;
      state.ready = true;
      if (held !== undefined) setFailure({ identity, message: "This draft has not been saved for reload. Keep this tab open and try saving again." });
      setLoaded({ identity, exists: saved.exists || held !== undefined || carried !== null, initial });
    })();
    state.tail = opening.catch(() => {
      if (cancelled) return;
      setFailure({ identity, message: "Your saved draft could not be opened. Reload to try again." });
    });
    return () => { cancelled = true; };
  }, [continuedFrom, draftKey, enabled, identity, orgId, originKey, state, store, userId]);

  const run = useCallback((action: () => Promise<void>, message: string): Promise<void> => {
    const result = trackComposerDraftWork(state.tail.then(action).then(() => {
      if (visibleState.current !== state) return;
      const unsaved = orgId !== undefined && userId !== undefined
        && readUnsavedComposerDraft({ orgId, userId }, state.key) !== undefined;
      setFailure(current => current?.identity !== identity ? current : unsaved
        ? { identity, message: "Your draft could not be saved for reload. Keep this tab open." }
        : null);
    }).catch((cause: unknown) => {
      if (visibleState.current === state) setFailure({ identity, message });
      throw cause;
    }));
    state.tail = result.catch(() => undefined);
    return result;
  }, [identity, orgId, state, userId]);

  const persist = useCallback((snapshot: ComposerDraftSnapshot) => {
    if (store === undefined || orgId === undefined || userId === undefined) return;
    state.active = true;
    rememberUnsavedComposerDraft({ orgId, userId }, state.key, snapshot);
    if (snapshot.files.length > 0) {
      try { window.sessionStorage.setItem(`console-file-draft:${draftKey}`, "unsaved"); } catch { /* The durable attempt below reports a refused marker too. */ }
    }
    state.pendingSave = snapshot;
    if (state.saveQueued) return;
    state.saveQueued = true;
    void run(async () => {
      const snapshot = state.pendingSave!;
      state.pendingSave = undefined;
      state.saveQueued = false;
      if (snapshot.text.length === 0 && snapshot.files.length === 0) {
        if (state.expected !== null && !await store.clear({ orgId, userId }, state.key, state.expected)) {
          throw new Error("Draft conflict: a newer file selection is already saved.");
        }
        state.expected = null;
      } else {
        await store.write({ orgId, userId }, state.key, snapshot, { expectedRevision: state.expected, recoverable: state.recoverable });
        state.expected = snapshot.revision;
      }
      if (state.latest?.revision === snapshot.revision) {
        if (snapshot.files.length > 0) window.sessionStorage.setItem(`console-file-draft:${draftKey}`, "saved");
        else window.sessionStorage.removeItem(`console-file-draft:${draftKey}`);
      }
      forgetUnsavedComposerDraft({ orgId, userId }, state.key, snapshot.revision);
    }, "Your draft could not be saved for reload. Keep this tab open.").catch(() => undefined);
  }, [draftKey, orgId, run, state, store, userId]);

  const onChange = useCallback((text: string, files: readonly File[], clearingSubmission = false) => {
    if (!state.ready) return;
    if (clearingSubmission && text.length === 0 && files.length === 0
      && state.latest?.revision === state.submittedRevision) return;
    if (state.latest?.text === text && state.latest.files.length === files.length
      && state.latest.files.every((file, index) => file === files[index])) return;
    const snapshot: ComposerDraftSnapshot = { revision: crypto.randomUUID(), text, files: [...files] };
    state.latest = snapshot;
    if (text.length > 0 || files.length > 0 || state.active) persist(snapshot);
  }, [persist, state]);
  const retrySave = useCallback(() => {
    if (orgId === undefined || userId === undefined || !state.ready) return;
    const held = readUnsavedComposerDraft({ orgId, userId }, state.key);
    if (held === undefined) return;
    const snapshot = { ...held, revision: crypto.randomUUID() };
    state.latest = snapshot;
    persist(snapshot);
  }, [orgId, persist, state, userId]);

  const capture = useCallback((text?: string, files?: readonly File[]) => {
    if (text === undefined || files === undefined) return state.active && state.latest !== null ? state.latest : undefined;
    if (!state.active && files.length === 0) return undefined;
    const same = state.latest?.text === text && state.latest.files.length === files.length
      && state.latest.files.every((file, index) => file === files[index]);
    // Attachment conversion can outlast new typing. Capture the submitted bytes,
    // without consuming the newer revision that now owns the visible composer.
    const captured = same ? state.latest! : { revision: crypto.randomUUID(), text, files: [...files] };
    state.submittedRevision = captured.revision;
    return captured;
  }, [state]);
  const claim = useCallback(async (deliveryId: string, snapshot: ComposerDraftSnapshot, options: { readonly queued?: boolean } = {}) => {
    if (store === undefined || orgId === undefined || userId === undefined) return;
    await run(async () => {
      const consumeRevision = state.latest?.revision === snapshot.revision ? state.expected : undefined;
      await store.claim({ orgId, userId }, state.key, deliveryId, snapshot, { consumeRevision, preparing: true, ...options });
      if (state.expected === snapshot.revision || consumeRevision !== undefined) state.expected = null;
      forgetUnsavedComposerDraft({ orgId, userId }, state.key, snapshot.revision);
      const saved = await store.read({ orgId, userId }, state.key);
      if (visibleState.current === state) setRejected({ identity, items: recoverableRequests(saved.pending) });
    }, "Your file draft could not be prepared safely. Keep this tab open and try sending again.");
  }, [identity, orgId, run, state, store, userId]);
  const markDispatched = useCallback(async (deliveryId: string) => {
    if (store === undefined || orgId === undefined || userId === undefined) return;
    await run(() => store.markDispatched({ orgId, userId }, state.key, deliveryId),
      "Your file draft could not be prepared safely. Keep this tab open and try sending again.");
  }, [orgId, run, state, store, userId]);
  const settle = useCallback(async (deliveryId: string, outcome: "accepted" | "rejected" | "uncertain") => {
    if (store === undefined || orgId === undefined || userId === undefined) return;
    await run(async () => {
      if (outcome !== "uncertain") await store.settle({ orgId, userId }, deliveryId, outcome);
      const saved = await store.read({ orgId, userId }, state.key);
      state.expected = saved.draft?.revision ?? null;
      if (visibleState.current === state) setRejected({ identity, items: recoverableRequests(saved.pending) });
    }, "Your delivery was processed, but its file draft could not be updated. Keep this tab open.");
  }, [identity, orgId, run, state, store, userId]);


  const canRetrySave = enabled && state.ready && readUnsavedComposerDraft({ orgId, userId }, state.key) !== undefined;
  return useMemo(() => enabled ? {
    identity, composerIdentity, restoring: loaded?.identity !== identity,
    exists: loaded?.identity === identity && loaded.exists,
    initial: loaded?.identity === identity ? loaded.initial : null,
    error: failure?.identity === identity ? failure.message : null, canRetrySave,
    rejected: rejected?.identity === identity ? rejected.items : [],
    onChange, capture, claim, markDispatched, settle, retrySave
  } : undefined, [canRetrySave, capture, claim, composerIdentity, enabled, failure, identity, loaded, markDispatched, onChange, rejected, retrySave, settle]);
}
