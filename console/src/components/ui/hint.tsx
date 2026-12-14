"use client"

import { ArrowUpRightIcon } from "@/components/ui/icons"
import { cloneElement, isValidElement, useRef, useState, type ComponentProps, type PointerEvent, type ReactElement, type ReactNode } from "react"
import { ShortcutKeys } from "@/components/ui/shortcut-keys"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { ShortcutId } from "@/lib/keyboard-shortcuts"
import { cn } from "@/lib/utils"

export interface HintProps extends Omit<ComponentProps<typeof TooltipTrigger>, "children" | "asChild"> {
  /** The tooltip text. Nothing is shown when it is empty. */
  label: ReactNode
  side?: ComponentProps<typeof TooltipContent>["side"]
  /** A keyboard shortcut that does the same thing, printed after the label. */
  shortcut?: ShortcutId
  /**
   * Shows only while the pointer is over the element, never for focus alone.
   * For a menu's button, which gets the focus back each time its menu closes.
   */
  hoverOnly?: boolean
  /** `link` draws the label as an address card, as a link pill's hover shows where it goes. */
  variant?: "default" | "link"
  /** For a `link` hint, where clicking the card goes, as clicking the link itself does. */
  href?: string
  /** A single element that receives the hover and focus. */
  children: ReactElement<{ disabled?: boolean; className?: string }>
}

/**
 * The console's hover tooltip, the same one the recent chats list uses. Use it
 * in place of a native `title` attribute so every tooltip looks alike.
 *
 * Extra props are passed to the trigger, so a Hint can sit inside another
 * `asChild` trigger, such as a dropdown or dialog trigger, without taking over
 * its state. A disabled child gets a focusable wrapper, because a disabled
 * button fires no pointer events and could never show its reason.
 */
export function Hint({ label, side = "top", shortcut, hoverOnly = false, variant = "default", href, children, ...triggerProps }: HintProps) {
  const hovered = useRef(false)
  const [open, setOpen] = useState(false)
  if (label === null || label === undefined || label === "" || label === false) {
    return Object.keys(triggerProps).length ? cloneElement(children, triggerProps) : children
  }
  const disabled = isValidElement(children) && children.props.disabled === true
  const target = disabled ? (
    <span className="inline-flex" tabIndex={0}>
      {cloneElement(children, { className: cn(children.props.className, "pointer-events-none") })}
    </span>
  ) : (
    children
  )
  // The tooltip still opens on focus, so a hover-only hint lets that through
  // only while the pointer is over the element.
  const hover = hoverOnly ? {
    root: { open, onOpenChange: (next: boolean) => setOpen(next && hovered.current) },
    trigger: {
      onPointerEnter: (event: PointerEvent<HTMLButtonElement>) => { hovered.current = true; triggerProps.onPointerEnter?.(event) },
      onPointerLeave: (event: PointerEvent<HTMLButtonElement>) => { hovered.current = false; triggerProps.onPointerLeave?.(event) },
    },
  } : undefined
  return (
    <TooltipProvider>
      <Tooltip {...hover?.root}>
        <TooltipTrigger asChild {...triggerProps} {...hover?.trigger}>
          {target}
        </TooltipTrigger>
        {variant === "link" ? (
          <TooltipContent
            className={cn(
              "max-w-sm rounded-[9px] border-border bg-popover p-0 text-caption text-popover-foreground dark:border-border",
              href !== undefined && "pointer-events-auto"
            )}
            side={side}
            sideOffset={8}
          >
            {href === undefined ? (
              <span className="flex min-w-0 items-center gap-2 px-3 py-1.5">
                <span className="min-w-0 truncate">{label}</span>
                <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </span>
            ) : (
              <a className="flex min-w-0 items-center gap-2 px-3 py-1.5 hover:text-foreground" href={href} rel="noopener noreferrer" target="_blank">
                <span className="min-w-0 truncate">{label}</span>
                <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              </a>
            )}
          </TooltipContent>
        ) : (
          <TooltipContent className="text-caption" side={side} sideOffset={6}>
            {label}
            {shortcut !== undefined && <ShortcutKeys className="ml-2" shortcut={shortcut} />}
          </TooltipContent>
        )}
      </Tooltip>
    </TooltipProvider>
  )
}
