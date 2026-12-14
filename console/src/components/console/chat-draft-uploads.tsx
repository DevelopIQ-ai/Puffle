"use client";

import { createContext, useCallback, useContext, type ReactNode } from "react";
import { useIdentityAuth, useIdentityCurrent } from "@/lib/identity";
import { useChatFileUploads } from "./use-chat-file-uploads";
import { useChatImageUploads } from "./use-chat-image-uploads";

type ChatDraftUploads = {
  images: ReturnType<typeof useChatImageUploads>;
  files: ReturnType<typeof useChatFileUploads>;
  isCurrentIdentity: () => boolean;
};
const DraftUploads = createContext<ChatDraftUploads | null>(null);

/** Uploads belong to the chat, independently of a replay's replaceable store. */
export function ChatDraftUploadsProvider({ draftKey, tenantKey, children }: {
  draftKey: string;
  tenantKey: string;
  children: ReactNode;
}) {
  const { userId } = useIdentityAuth();
  const currentIdentity = useIdentityCurrent();
  const isCurrentIdentity = useCallback(
    () => {
      const current = currentIdentity();
      return (current.orgId ?? current.userId ?? "signed-out") === tenantKey && current.userId === userId;
    },
    [currentIdentity, tenantKey, userId]
  );
  const images = useChatImageUploads({ draftKey });
  const files = useChatFileUploads({ draftKey, tenantKey, userId, isCurrentIdentity });
  return <DraftUploads.Provider value={{ images, files, isCurrentIdentity }}>{children}</DraftUploads.Provider>;
}

export function useChatDraftUploads() { return useContext(DraftUploads); }
