"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useChatAppearance } from "./chat-appearance";
import { chatPane, composerColumn } from "./chat-column";
import { ChatOpening } from "./chat-opening";
import { MonitorIcon, PanelIcon } from "@/components/ui/icons";

/** How long a chat's content may take before its skeleton is drawn. */
const SKELETON_DELAY_MS = 400;

/**
 * What a chat looks like while it is being replayed: the shape of the surface it
 * is about to become, drawn in place of the transcript and composer, rather than
 * a line of text on an empty page. Nothing here is real content, so it is hidden
 * from assistive technology and the wait is announced once instead.
 */
export function ChatSkeleton() {
  return (
    <div className="chat-skeleton">
      <p className="sr-only" role="status">
        Opening chat
      </p>
      <ChatSkeletonTurns className="chat-skeleton-transcript" />
      <div className="chat-skeleton-composer" aria-hidden />
    </div>
  );
}

/**
 * A new chat while the console loads, laid out like the page it becomes: the
 * header and question are already real, and only the composer and its
 * suggestions wait as shapes, so nothing moves when they arrive.
 */
export function NewChatSkeleton({ sidebarHidden, onShowSidebar }: { sidebarHidden: boolean; onShowSidebar: () => void }) {
  return (
    <div className={cn("workspace with-chat-topbar topbar-unruled", sidebarHidden && "sidebar-hidden")}>
      {sidebarHidden && (
        <button className="icon-button sidebar-show-button" type="button" aria-label="Show sidebar" aria-expanded={false} onClick={onShowSidebar}>
          <PanelIcon />
        </button>
      )}
      <header className="topbar chat-topbar">
        <span className="topbar-heading">
          <span className="topbar-title">New chat</span>
        </span>
        <div className="topbar-actions" aria-hidden>
          <span className="icon-button computer-toggle"><MonitorIcon /></span>
        </div>
      </header>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-row">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-row" aria-label="Chat workspace">
          <div className={cn(chatPane, "flex min-h-0 min-w-0 flex-1 flex-col justify-center pb-16")}>
            <p className="sr-only" role="status">Opening chat</p>
            <ChatOpening />
            <div className={cn(composerColumn, "shrink-0 pb-10 md:pb-6")} aria-hidden>
              <div className="chat-skeleton-composer chat-skeleton-composer-opening" />
            </div>
            <div className={cn(composerColumn, "flex shrink-0 flex-wrap items-center justify-center gap-2 pb-4")} aria-hidden>
              {SKELETON_OPENER_WIDTHS.map((width, index) => (
                <span className="skeleton h-7 rounded-full" key={index} style={{ width }} />
              ))}
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * The turns of a chat whose content is still on its way. Content that lands
 * within the delay simply appears, so a quick open never flashes a loader.
 */
export function DelayedChatSkeletonTurns({ className, onShown }: { className?: string; onShown?: () => void }) {
  const [shown, setShown] = useState(false);
  const shownRef = useRef(onShown);
  useEffect(() => { shownRef.current = onShown; });
  useEffect(() => {
    const timer = setTimeout(() => { setShown(true); shownRef.current?.(); }, SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return shown ? <ChatSkeletonTurns className={cn("chat-skeleton-fade-in", className)} /> : null;
}

export function ChatSkeletonTurns({ className }: { className?: string }) {
  const turns = useChatAppearance() === "agent" ? AGENT_SKELETON_TURNS : SKELETON_TURNS;
  return (
    <div className={className} aria-hidden data-chat-skeleton="">
      {turns.map((turn, index) => (
        <div className={`chat-skeleton-turn ${turn.from}`} key={index}>
          {turn.lines.map((width, line) => (
            <span
              className="chat-skeleton-line"
              key={line}
              style={{ animationDelay: `${(index * 2 + line) * 90}ms`, width }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * A short, plausible transcript: an asked-and-answered pair and the start of a
 * third, so the loader settles the layout the replay lands into instead of
 * shifting it. Widths are uneven because real messages are.
 */
const SKELETON_TURNS: ReadonlyArray<{ from: "user" | "assistant" | "run" | "agent"; lines: readonly string[] }> = [
  { from: "user", lines: ["58%"] },
  { from: "assistant", lines: ["92%", "84%", "46%"] },
  { from: "user", lines: ["38%"] },
  { from: "assistant", lines: ["88%", "62%"] }
];

/** An agent's thread: a run it started, its work and reply in bubbles, then a message to it. */
const AGENT_SKELETON_TURNS: typeof SKELETON_TURNS = [
  { from: "run", lines: ["30%"] },
  { from: "agent", lines: ["18%", "72%"] },
  { from: "user", lines: ["46%"] },
  { from: "agent", lines: ["18%", "58%"] }
];

/** Roughly the widths of a new chat's suggestion chips. */
const SKELETON_OPENER_WIDTHS = ["212px", "118px", "130px", "102px"];
