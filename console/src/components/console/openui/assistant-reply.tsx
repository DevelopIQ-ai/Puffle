"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import { splitOpenUiReply } from "../../../../../agent/lib/openui-reply";
import { MessageResponse } from "@/components/ai-elements/message";
import { AGENT_BUBBLE, AGENT_BUBBLE_WIDTH, useChatAppearance } from "@/components/console/chat-appearance";
import { assistantMarkdownComponents } from "@/components/console/link-preview";
import { FINISHED_PACE_MS, pacedLength, STREAMING_PACE_MS, wordCut } from "@/lib/paced-text";
import { cn } from "@/lib/utils";

// The block renderer is its own chunk, off a chat's first paint.
const loadOpenUiBlock = () => import("./openui-block");
const OpenUiBlock = dynamic(loadOpenUiBlock, { ssr: false });

/** Preloads the block renderer while the page is idle. */
export function usePreloadOpenUi() {
  useEffect(() => {
    const load = () => void loadOpenUiBlock().catch(() => undefined);
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(load, { timeout: 5000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(load, 1500);
    return () => window.clearTimeout(id);
  }, []);
}

/**
 * The part of a reply to draw now. Text already there when the reply mounts,
 * such as a reopened chat's answer so far, shows at once; text that arrives
 * while it is on screen is drawn at a pace, a word at a time.
 */
function usePacedText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(text);
  const pace = useRef({ length: text.length, text });
  useEffect(() => {
    const current = pace.current;
    // Anything other than more of the same text, such as a rewrite, shows whole.
    if (!text.startsWith(current.text.slice(0, Math.floor(current.length)))) current.length = text.length;
    current.text = text;
    // Reduced motion draws text as it arrives, as it already does without the word fade.
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true) current.length = text.length;
    if (current.length >= text.length) {
      current.length = text.length;
      setShown(text);
      return;
    }
    let frame = 0;
    let last = performance.now();
    const step = (now: number) => {
      current.length = pacedLength(current.length, text.length, now - last, streaming ? STREAMING_PACE_MS : FINISHED_PACE_MS);
      last = now;
      setShown(text.slice(0, wordCut(text, current.length)));
      if (current.length < text.length) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [streaming, text]);
  return text.startsWith(shown) ? shown : text;
}

/** One assistant reply: markdown with any interface blocks drawn in place. */
export function AssistantReply({ text: received, streaming, answered = false }: { text: string; streaming: boolean; answered?: boolean }) {
  const text = usePacedText(received, streaming);
  const segments = useMemo(() => splitOpenUiReply(text), [text]);
  if (segments.length === 1 && segments[0]!.kind === "markdown") {
    return <ReplyText animating={streaming} text={segments[0]!.text} />;
  }
  return (
    <div className="flex flex-col gap-4">
      {segments.map((segment, index) => segment.kind === "markdown"
        ? <ReplyText animating={streaming && index === segments.length - 1} key={index} text={segment.text} />
        : <OpenUiBlock answered={answered} key={index} source={segment.source} streaming={streaming && !segment.complete} />)}
    </div>
  );
}

/** A reply's words; in an agent's conversation they sit in the agent's bubble, and interface blocks stay outside it. */
function ReplyText({ text, animating }: { text: string; animating: boolean }) {
  const bubbled = useChatAppearance() === "agent";
  const response = <MessageResponse components={assistantMarkdownComponents} isAnimating={animating}>{text}</MessageResponse>;
  if (!bubbled) return response;
  if (text.trim().length === 0) return null;
  return <div className={cn(AGENT_BUBBLE, AGENT_BUBBLE_WIDTH, "w-fit")} data-agent-bubble="">{response}</div>;
}
