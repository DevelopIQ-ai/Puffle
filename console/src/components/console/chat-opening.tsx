import type { ReactNode } from "react";
import { PuffleMark } from "@/components/puffle-mark";
import { cn } from "@/lib/utils";
import { composerColumn } from "./chat-column";

/**
 * What a new chat opens on: the question sits directly above the composer that
 * answers it, so the box you are meant to type in is where you are looking.
 */
export function ChatOpening({ title = "What should we work on?" }: { title?: ReactNode }) {
  return (
    <div className={cn(composerColumn, "flex shrink-0 flex-col items-center gap-3 pb-3 text-center")}>
      <PuffleMark role="img" aria-label="Puffle" aria-hidden={false} className="chat-opening-mark" />
      <h1 className="chat-opening-title">{title}</h1>
    </div>
  );
}
