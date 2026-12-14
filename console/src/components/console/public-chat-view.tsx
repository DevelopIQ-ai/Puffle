"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ChatAttachmentUrlContext, useMarksPublicPage } from "@/components/console/public-page";
import { historicalTranscriptFromTurns, type HistoricalTranscriptTurn } from "@/lib/historical-transcript";
import type { TranscriptMessage } from "@/lib/transcript-message";
import { Transcript } from "./transcript";

interface PublishedChat {
  sessionId: string;
  title: string | null;
  truncated: boolean;
  turns: HistoricalTranscriptTurn[];
}

/** Saved images of a published chat are read through its public route, never the workspace one. */
const publicAttachmentUrl = (sessionId: string, attachmentId: string) =>
  `/api/public/chats/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;

function publicMedia(sessionId: string, messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  const id = encodeURIComponent(sessionId);
  return JSON.parse(JSON.stringify(messages).replaceAll(`/api/chats/${id}/media/`, `/api/public/chats/${id}/media/`)) as TranscriptMessage[];
}

async function copyChat(sessionId: string): Promise<string> {
  const response = await fetch("/api/chats/copy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId })
  });
  const body = await response.json().catch(() => null) as { ok?: boolean; sessionId?: string; error?: string } | null;
  if (!response.ok || body?.ok !== true || typeof body.sessionId !== "string") throw new Error(body?.error ?? "copy_failed");
  return body.sessionId;
}

/**
 * A chat its owner published, read-only. Signed out, it offers sign-up; signed
 * in, it copies the conversation into the reader's own workspace as a new chat
 * they can continue. The original is never changed.
 */
export function PublicChatView({ sessionId, signedIn, copyOnOpen = false }: {
  sessionId: string;
  signedIn: boolean;
  copyOnOpen?: boolean;
}) {
  useMarksPublicPage(!signedIn);
  const [chat, setChat] = useState<PublishedChat | null>(null);
  const [failed, setFailed] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyStarted = useRef(false);

  useEffect(() => {
    let current = true;
    fetch(`/api/public/chats/${encodeURIComponent(sessionId)}`, { cache: "no-store" })
      .then(async (response) => {
        const body = await response.json().catch(() => null) as { ok?: boolean; chat?: PublishedChat } | null;
        if (!current) return;
        if (!response.ok || body?.ok !== true || body.chat === undefined) setFailed(true);
        else setChat(body.chat);
      })
      .catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [sessionId]);

  const messages = useMemo(() => chat === null ? [] : publicMedia(sessionId, historicalTranscriptFromTurns({
    sessionId,
    tenantKey: "public",
    turns: chat.turns,
    complete: true,
    cursor: ""
  }).messages), [chat, sessionId]);

  const continueChat = async () => {
    if (!signedIn) {
      const back = `/chats/${encodeURIComponent(sessionId)}?copy=1`;
      window.location.assign(`/sign-up?redirect_url=${encodeURIComponent(back)}`);
      return;
    }
    if (copyStarted.current) return;
    copyStarted.current = true;
    setCopying(true);
    setCopyError(null);
    try {
      window.location.assign(`/chats/${encodeURIComponent(await copyChat(sessionId))}`);
    } catch (cause) {
      copyStarted.current = false;
      setCopying(false);
      setCopyError(cause instanceof Error && cause.message === "chat_too_long"
        ? "This chat is too long to copy."
        : "Could not copy this chat. Try again.");
    }
  };

  useEffect(() => {
    if (copyOnOpen && signedIn && chat !== null) void continueChat();
    // Copies once, as soon as the chat it copies has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [copyOnOpen, signedIn, chat]);

  return (
    <div className="flex h-dvh min-h-0 flex-col bg-background text-foreground">
      <header className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <a className="shrink-0 font-semibold" href="/">Puffle</a>
          <span className="truncate text-muted-foreground">{chat?.title ?? "Shared chat"}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {copyError !== null && <span className="text-sm text-destructive">{copyError}</span>}
          {!failed && (
            <Button disabled={copying || chat === null} onClick={() => void continueChat()} size="sm">
              {copying ? "Copying..." : signedIn ? "Continue in my workspace" : "Sign up to continue"}
            </Button>
          )}
        </div>
      </header>
      <main className="flex min-h-0 flex-1 flex-col">
        {failed ? (
          <p className="m-auto text-muted-foreground">This chat is not available.</p>
        ) : chat === null ? (
          <p className="m-auto text-muted-foreground">Loading...</p>
        ) : (
          <>
            {chat.truncated && <p className="px-4 pt-3 text-center text-sm text-muted-foreground">Showing the newest messages of this chat.</p>}
            <ChatAttachmentUrlContext.Provider value={publicAttachmentUrl}>
              <Transcript initialAtBottom={false} messages={messages} running={false} sessionId={sessionId} questionsDead />
            </ChatAttachmentUrlContext.Provider>
          </>
        )}
      </main>
    </div>
  );
}
