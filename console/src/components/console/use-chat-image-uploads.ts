"use client";

import { useEffect, useMemo, useReducer, useRef } from "react";
import {
  createChatImageUploadController,
  type ChatImageUploadController,
  type ImageUploadState
} from "@/lib/chat-image-upload";
import { clearDeliveryImagePreviews } from "@/lib/chat-image-previews";
import type { ComposerAttachment } from "@/lib/eve-chat";

export type ChatImageCapture =
  | { readonly attachment: ComposerAttachment; readonly refusal?: undefined }
  | { readonly attachment?: undefined; readonly refusal: string }
  | null;

export interface ChatImageUploads {
  /** Tags ephemeral preview state belonging to this scope for teardown. */
  readonly previewScope: symbol;
  /** Registers a selected image's prepare and upload work; fires immediately. */
  readonly attach: (selectionId: string, file: File) => void;
  /** The user removed the selection: its upload stops publishing to the chip. */
  readonly detach: (selectionId: string) => void;
  /** Re-runs a failed selection; the send's own retry goes through capture. */
  readonly retryUpload: (selectionId: string) => void;
  /**
   * What a send takes from a managed selection: the attachment carrying the
   * upload promise and its local preview. `refusal` names a deterministic
   * failure the send must refuse on instead of silently omitting the image.
   */
  readonly capture: (selectionId: string, file: File, previewUrl: string) => ChatImageCapture;
  readonly state: (selectionId: string) => ImageUploadState | undefined;
  readonly error: (selectionId: string) => string | undefined;
  readonly retryable: (selectionId: string) => boolean;
  /**
   * The scope's stored uploads were discarded remotely; ready entries go back
   * to uploading state so reuse re-posts instead of referencing deleted rows.
   */
  readonly invalidateStored: () => void;
  readonly setSession: (sessionId: string) => void;
}

const UNPREPARED_MESSAGE = "Your image could not be prepared for this chat. Try again.";

/**
 * Owns one chat's image upload controller and re-renders when it publishes.
 * The controller is bound to the draft key: a chat switch disposes it with
 * its previews, and first-chat promotion binds its later uploads to the
 * accepted session through `setSession`.
 */
export function useChatImageUploads(scope: {
  readonly draftKey: string;
  readonly sessionId?: string;
}): ChatImageUploads {
  const [, force] = useReducer((count: number) => count + 1, 0);
  const controller = useMemo<ChatImageUploadController>(
    () => createChatImageUploadController({ draftKey: scope.draftKey }),
    [scope.draftKey]
  );
  const previewScope = useMemo(() => Symbol(scope.draftKey), [scope.draftKey]);

  // A controller ends only when its draftKey successor replaces it. Disposing
  // inside a cleanup would kill the live controller on any effect replay, and
  // StrictMode's dev remount runs exactly that while its chips still attach.
  const previous = useRef<ChatImageUploadController | null>(null);
  useEffect(() => {
    const prior = previous.current;
    previous.current = controller;
    if (prior !== null && prior !== controller) prior.dispose();
  }, [controller]);

  useEffect(() => {
    const unsubscribe = controller.subscribe(force);
    return () => {
      unsubscribe();
      clearDeliveryImagePreviews(previewScope);
    };
  }, [controller, previewScope]);

  useEffect(() => {
    if (scope.sessionId !== undefined) controller.setSession(scope.sessionId);
  }, [controller, scope.sessionId]);

  return useMemo<ChatImageUploads>(() => ({
    previewScope,
    attach: (selectionId, file) => {
      void controller.ensure(selectionId, file).catch(() => undefined);
    },
    detach: (selectionId) => {
      controller.remove(selectionId);
    },
    retryUpload: (selectionId) => {
      void controller.retry(selectionId).catch(() => undefined);
    },
    capture: (selectionId, file, previewUrl) => {
      const state = controller.state(selectionId);
      if (state === undefined) return null;
      if (state === "failed" && !controller.retryable(selectionId)) {
        return { refusal: controller.error(selectionId) ?? UNPREPARED_MESSAGE };
      }
      // Send makes the single retry attempt a recoverable failure is allowed;
      // a second failure rejects through the send's normal refusal path.
      const promise = state === "failed"
        ? controller.retry(selectionId)
        : controller.ensure(selectionId, file);
      const ready = controller.ready(selectionId);
      const prepared = ready?.attachment ?? controller.prepared(selectionId);
      return {
        attachment: {
          ...(prepared?.filename === undefined && file.name.length === 0 ? {} : { filename: prepared?.filename ?? file.name }),
          mediaType: prepared?.mediaType ?? file.type,
          url: prepared?.url ?? previewUrl,
          file,
          imageUpload: {
            promise,
            previewUrl,
            ...(ready === undefined ? {} : { digest: ready.stored.id.slice("upload:".length) })
          }
        }
      };
    },
    state: (selectionId) => controller.state(selectionId),
    error: (selectionId) => controller.error(selectionId),
    retryable: (selectionId) => controller.retryable(selectionId),
    setSession: (sessionId) => controller.setSession(sessionId),
    invalidateStored: () => controller.invalidateStored()
  }), [controller, previewScope]);
}
