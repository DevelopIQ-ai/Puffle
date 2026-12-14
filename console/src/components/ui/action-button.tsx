import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

/**
 * The console has four buttons and no others.
 *
 * - `primary` is the one thing a page expects you to do: New automation, Add.
 * - `outline` is everything else that is still a button: Directory, Cancel.
 * - `dashed` is a place to put something that is not there yet: Add destination.
 * - `text` is an action that should not draw a box at all: Edit, Remove.
 * - `inverse` is the main button on a first-run tip: a tip's Next.
 *
 * Anything that needs a fifth belongs in this file as a fifth, so the console
 * keeps reading as one product rather than as a page per person who built it.
 */
export const buttonBase =
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-[8px] text-action transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5"

export const buttonVariants = {
  /**
   * Disabled is spelled out rather than left to the base opacity: fading a
   * filled button drags its label toward its own fill, and the label is the
   * part that has to stay readable. Off, it stops being filled instead.
   */
  primary:
    "bg-puffle-fill text-puffle-on-fill shadow-2xs hover:bg-puffle-fill/85 disabled:opacity-100 disabled:bg-[var(--puffle-tray)] disabled:text-[var(--puffle-text-muted)] disabled:shadow-none",
  outline:
    "border border-[#E9E9E9] bg-background text-[#7A7979] hover:bg-muted hover:text-foreground dark:border-border dark:bg-transparent dark:text-muted-foreground dark:hover:bg-muted",
  /**
   * An action that destroys something, like Delete: the outline button in
   * red, in both themes. Spelled out for dark mode too, since the outline's
   * own dark text colour would otherwise win over a red added on top.
   */
  danger:
    "border border-[#E9E9E9] bg-background text-destructive hover:bg-destructive/10 dark:border-border dark:bg-transparent dark:text-destructive dark:hover:bg-destructive/15",
  /**
   * The confirming button of a destructive window, like Disconnect: filled
   * red, so it is never mistaken for the window's ordinary main action.
   */
  destructive:
    "bg-[var(--danger)] text-white shadow-2xs hover:opacity-90",
  dashed:
    "border border-dashed border-[#D4D4D4] bg-transparent text-[#7A7979] hover:border-[#B4B4B4] hover:text-foreground dark:border-border dark:text-muted-foreground dark:hover:border-muted-foreground/60",
  text:
    "bg-transparent text-[#7A7979] hover:text-foreground dark:text-muted-foreground",
  /**
   * The small action a card or row carries: Connect on a plugin, Add on a
   * directory entry. A quiet hairline outline with a muted label that fills in
   * on hover, so a page of cards never turns into a page of buttons, and it
   * never looks like the recessed fields people type into.
   */
  chip:
    "border border-[var(--puffle-border)] bg-[var(--puffle-card-action)] text-puffle-muted hover:bg-[var(--puffle-card-action-hover)] hover:text-puffle focus-visible:bg-[var(--puffle-card-action-hover)] focus-visible:text-puffle",
  /**
   * The one thing to do on a first-run tip: light on the dark tip, in both
   * themes, from the tip's own colours in globals.css.
   */
  inverse:
    "bg-tip-action text-tip-action-text shadow-2xs hover:bg-tip-action/90",
} as const

export const buttonSizes = {
  md: "h-[36px] px-4",
  sm: "h-[32px] gap-1.5 px-3",
  /** Small enough to sit inside a table row without stretching it. */
  xs: "h-[24px] gap-1.5 px-2.5",
  /** The size a card's own action is, on Plugins and in the directory. */
  chip: "h-7 gap-1 rounded-[var(--puffle-radius-md)] px-2.5 text-action",
} as const

export function ActionButton({
  variant = "outline",
  size = "md",
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & {
  variant?: keyof typeof buttonVariants
  size?: keyof typeof buttonSizes
}) {
  return (
    <button
      data-slot="action-button"
      data-variant={variant}
      className={cn(buttonBase, buttonVariants[variant], buttonSizes[size], className)}
      type={type}
      {...props}
    />
  )
}
