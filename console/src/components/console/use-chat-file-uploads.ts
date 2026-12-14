"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import type { ComposerAttachment } from "@/lib/eve-chat";
import { createGeneralFileUploadController } from "@/lib/general-file-upload";

/** Uses the same draft and promotion boundaries as compose-time image uploads. */
export function useChatFileUploads(scope: { readonly draftKey: string; readonly tenantKey: string; readonly userId: string | null | undefined; readonly isCurrentIdentity?: () => boolean; readonly sessionId?: string }) {
  const [, force] = useReducer((count: number) => count + 1, 0);
  const identity = JSON.stringify([scope.tenantKey, scope.userId ?? null]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const controller = useMemo(() => createGeneralFileUploadController({ draftKey: scope.draftKey,
    expectedIdentity: scope.userId ? { organizationId: scope.tenantKey, userId: scope.userId } : undefined }, {},
    () => !!scope.userId && currentIdentity.current === identity && (scope.isCurrentIdentity?.() ?? true)), [scope.draftKey, identity]);
  const previous = useRef<{ revokeIfIdentityChanged(): void; dispose(): void } | null>(null);
  useEffect(() => {
    const prior = previous.current;
    previous.current = controller;
    if (prior !== null && prior !== controller) { prior.revokeIfIdentityChanged(); prior.dispose(); }
  }, [controller]);
  const lifetime = useRef(0);
  useEffect(() => {
    lifetime.current += 1;
    const unsubscribe = controller.subscribe(force);
    return () => {
      unsubscribe();
      const ended = ++lifetime.current;
      // StrictMode replays setup synchronously; actual unmount owns cleanup.
      queueMicrotask(() => { if (lifetime.current === ended) controller.dispose(); });
    };
  }, [controller]);
  useEffect(() => {
    if (scope.sessionId !== undefined) controller.setSession(scope.sessionId);
  }, [controller, scope.sessionId]);
  return useMemo(() => ({
    attach: (id: string, file: File, attachment?: ComposerAttachment) => { void controller.ensure(id, file, attachment).catch(() => undefined); },
    detach: controller.remove,
    retryUpload: (id: string) => { void controller.retry(id).catch(() => undefined); },
    capture: controller.capture,
    state: controller.state,
    error: controller.error,
    retryable: controller.retryable,
    setSession: controller.setSession,
    invalidateStored: (files: readonly { readonly id: string }[], filesInSubmission: readonly File[] = []) => controller.invalidateStored(files, filesInSubmission)
  }), [controller]);
}
export type ChatFileUploads = ReturnType<typeof useChatFileUploads>;
