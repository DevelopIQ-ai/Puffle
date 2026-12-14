"use client"

import * as React from "react"
import { ChevronDownIcon, ChevronUpIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

/** Twelve lines of chat text. */
const DEFAULT_MAX_HEIGHT = 264

/**
 * Content capped at a height that scrolls inside, with a toggle to show all of
 * it. The toggle appears only when the content is taller than the cap.
 */
export function ScrollClamp({
  children,
  className,
  maxHeight = DEFAULT_MAX_HEIGHT,
}: {
  children: React.ReactNode
  className?: string
  maxHeight?: number
}) {
  const viewport = React.useRef<HTMLDivElement>(null)
  const content = React.useRef<HTMLDivElement>(null)
  const regionId = React.useId()
  // Null until first measured; held at the cap meanwhile so long content never paints in full.
  const [overflowing, setOverflowing] = React.useState<boolean | null>(null)
  const [expanded, setExpanded] = React.useState(false)

  // Sizes come from the observer, not a layout read, so a row mounting in the windowed transcript forces no layout.
  React.useLayoutEffect(() => {
    const node = content.current
    if (!node) return
    if (typeof ResizeObserver === "undefined") {
      setOverflowing(false)
      return
    }
    // A pixel of slack: line heights can round a hair over the cap.
    const observer = new ResizeObserver(([entry]) => setOverflowing(entry!.contentRect.height > maxHeight + 1))
    observer.observe(node)
    return () => observer.disconnect()
  }, [maxHeight])

  const collapse = () => {
    setExpanded(false)
    // Keep the message in view once the rest of it folds away.
    requestAnimationFrame(() => {
      const node = viewport.current
      if (!node) return
      node.scrollTop = 0
      node.scrollIntoView({ block: "nearest" })
    })
  }

  const measuring = overflowing === null
  // Only content over the cap becomes a scroller, so short content scrolls and touches like plain text.
  const clamped = overflowing === true && !expanded
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      {/* The negative margin puts the scrollbar in the surrounding padding, off the text. */}
      <div
        className={cn(measuring && "overflow-hidden", clamped && "-mr-3 overflow-y-auto pr-3")}
        data-scroll-clamp={measuring ? "measuring" : overflowing ? (expanded ? "expanded" : "clamped") : "fits"}
        id={regionId}
        ref={viewport}
        style={measuring || clamped ? { maxHeight } : undefined}
        tabIndex={clamped ? 0 : undefined}
      >
        <div ref={content}>{children}</div>
      </div>
      {overflowing === true && (
        <button
          aria-controls={regionId}
          aria-expanded={expanded}
          className="inline-flex items-center gap-1 self-start text-caption text-muted-foreground transition-colors hover:text-foreground"
          onClick={expanded ? collapse : () => setExpanded(true)}
          type="button"
        >
          {expanded ? "Show less" : "Show more"}
          {expanded ? <ChevronUpIcon aria-hidden className="size-3.5" /> : <ChevronDownIcon aria-hidden className="size-3.5" />}
        </button>
      )}
    </div>
  )
}
