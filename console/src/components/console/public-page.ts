"use client";

import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

/** Set by a page that is safe to show a signed-out visitor, before the sign-in gate checks it. */
export const PublicPageContext = createContext<RefObject<boolean> | null>(null);

export function useMarksPublicPage(active: boolean): void {
  const marked = useContext(PublicPageContext);
  useLayoutEffect(() => {
    if (active && marked !== null) marked.current = true;
  }, [active, marked]);
}

/** Where a user's uploaded image in a chat is read from; a published chat reads them through its public route. */
export const ChatAttachmentUrlContext = createContext((sessionId: string, attachmentId: string) =>
  `/api/chats/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`);
