"use client";

import { useRef, useState, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * Text that says the whole of itself on hover, but only when it is cut off.
 *
 * Whether it is cut off is measured when the pointer arrives rather than when
 * the text is drawn, so a column that is resized, or a card that finishes
 * laying out later, still gets the right answer. It covers both a line cut at
 * its end and a paragraph clamped after a few lines.
 */
export function OverflowHint({
  label,
  className,
  children,
  side = "top",
}: {
  /** What the tooltip says, usually the same text in full. */
  label: string;
  /** The classes that do the cutting off, such as `truncate` or `line-clamp-3`. */
  className?: string;
  children: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const cutOff = () => {
    const element = ref.current;
    if (element === null) return false;
    // A pixel of slack: a clamped block can round to a hair over its own height.
    return element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;
  };

  return (
    <TooltipProvider>
      <Tooltip open={open} onOpenChange={(next) => setOpen(next && cutOff())}>
        <TooltipTrigger asChild>
          <span className={cn("block min-w-0", className)} ref={ref}>
            {children}
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs text-caption" side={side} sideOffset={6}>
          {label}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
