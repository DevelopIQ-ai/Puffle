"use client"

import * as React from "react"
import { cn } from "@/lib/utils"

/** How long a window's own entrance runs; sizes settle without easing until it is over. */
const OPENING_MS = 200
/** How long a height change eases, and the curve it follows. */
const EASE_MS = 260
const easeClassName = "transition-[height] duration-[260ms] ease-[cubic-bezier(0.2,0,0,1)] motion-reduce:transition-none"
// A flex column must scroll past these rather than squeeze them, or their overflow clips the content.
// Only the height is clipped, so rows, focus rings and scrollbars that reach past the sides stay visible.
const frameClassName = "shrink-0 overflow-x-visible overflow-y-clip"

/**
 * Grows and shrinks with its content instead of jumping: it measures what is
 * inside and eases its own height to match. While the window around it opens
 * it follows its content at once, so the opening and the easing never run
 * together, and changes that land in the same frame ease as one.
 */
export function SmoothHeight({ children, className }: { children: React.ReactNode; className?: string }) {
  const content = React.useRef<HTMLDivElement>(null)
  const [height, setHeight] = React.useState<number>()
  const [easing, setEasing] = React.useState(false)

  React.useEffect(() => {
    const node = content.current
    if (!node || typeof ResizeObserver === "undefined") return
    let frame = 0
    const opened = window.setTimeout(() => setEasing(true), OPENING_MS)
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      // Layout height, so the window's opening zoom never skews it.
      frame = requestAnimationFrame(() => setHeight(node.offsetHeight))
    })
    observer.observe(node)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      window.clearTimeout(opened)
    }
  }, [])

  return (
    <div
      className={cn(
        frameClassName,
        easing && easeClassName,
        className,
      )}
      style={{ height: height === undefined ? "auto" : height }}
    >
      {/* flow-root keeps children's margins inside, so the measured height never comes up short and clips them. */}
      <div className="flow-root" ref={content}>{children}</div>
    </div>
  )
}

/**
 * A section that opens and closes by easing its height, instead of appearing
 * and vanishing. Its content stays while it closes, so the rows slide away
 * rather than leaving an empty box behind, and is put away once it is shut.
 */
export function Collapse({ open, children, className }: { open: boolean; children: React.ReactNode; className?: string }) {
  const content = React.useRef<HTMLDivElement>(null)
  // Whether the content is in the page: from the moment it opens until it has finished closing.
  const [present, setPresent] = React.useState(open)
  if (open && !present) setPresent(true)
  const [contentHeight, setContentHeight] = React.useState(open ? undefined : 0)

  React.useEffect(() => {
    if (open) return
    const shut = window.setTimeout(() => setPresent(false), EASE_MS)
    return () => window.clearTimeout(shut)
  }, [open])

  React.useEffect(() => {
    const node = content.current
    if (!node || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => setContentHeight(node.offsetHeight))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return (
    <div className={cn(frameClassName, easeClassName, className)} inert={!open} style={{ height: open ? contentHeight ?? "auto" : 0 }}>
      <div className="flow-root" ref={content}>{(open || present) && children}</div>
    </div>
  )
}
