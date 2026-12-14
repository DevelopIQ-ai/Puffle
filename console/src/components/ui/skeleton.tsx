import type { CSSProperties } from "react"
import { cn } from "@/lib/utils"

/**
 * One placeholder shape with the console's travelling sheen, the same one the
 * chat loader uses. Size and shape come from `className` (`h-3 w-24`,
 * `size-10 rounded-[10px]`), so every page builds its loader from the same
 * piece. It is decoration only; the page announces the wait once itself.
 */
export function Skeleton({ className, delay, style }: {
  className?: string
  /** Staggers the sheen, in ms, so a column fills in top to bottom. */
  delay?: number
  style?: CSSProperties
}) {
  return (
    <span
      aria-hidden
      data-slot="skeleton"
      className={cn("skeleton block shrink-0 rounded-[6px]", className)}
      style={delay === undefined ? style : { animationDelay: `${delay}ms`, ...style }}
    />
  )
}

/**
 * A skeleton bar centred in a box as tall as one line of real text, so the
 * loader takes exactly the room the words will: `line` is that line's height
 * in px, and `className` sizes the bar inside it.
 */
export function SkeletonLine({ line, className, delay }: { line: number; className?: string; delay?: number }) {
  return (
    <span aria-hidden className="flex items-center" style={{ height: line }}>
      <Skeleton className={className} delay={delay} />
    </span>
  )
}
