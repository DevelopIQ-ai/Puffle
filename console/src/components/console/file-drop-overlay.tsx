"use client";

import { cn } from "@/lib/utils";
import { FileUpIcon } from "@/components/ui/icons";

/**
 * Shown over the chat pane while files are dragged across it, so it is clear a
 * drop anywhere attaches them. It covers the pane edge to edge, the blue line
 * runs along those edges, and while shown it takes the drag itself, so nothing
 * underneath can swallow the drop.
 */
export function FileDropOverlay({ visible }: { visible: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(
        "absolute inset-0 z-50 bg-background/85 backdrop-blur-sm transition-opacity duration-150",
        visible ? "opacity-100" : "pointer-events-none opacity-0"
      )}
    >
      <div className="flex size-full items-center justify-center rounded-lg border-2 border-primary-700">
        <div className="flex flex-col items-center gap-3 px-6 text-center">
          <div className="flex size-14 items-center justify-center rounded-2xl bg-primary-700/10 text-primary-700">
            <FileUpIcon className="size-7" />
          </div>
          <div className="flex flex-col gap-1">
            <p className="text-item-title text-foreground">Drop to attach</p>
            <p className="text-body text-muted-foreground">Images and files are added to your message</p>
          </div>
        </div>
      </div>
    </div>
  );
}
