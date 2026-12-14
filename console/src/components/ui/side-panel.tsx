"use client"

import type { ReactNode } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { ArrowLeftIcon, XIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

/**
 * A panel that slides in from the right over the page, for the details of one
 * thing picked from a list. It is a dialog underneath, so focus stays inside,
 * Escape closes it, and the list behind it stays where it was. The content
 * draws its own header, so a view inside the panel can swap it for another
 * one, with a back button, without closing the panel.
 */
export function SidePanel({
  open,
  onOpenChange,
  className,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  className?: string
  children: ReactNode
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay
          data-slot="side-panel-overlay"
          className="fixed inset-0 z-50 bg-[rgb(10_10_12/40%)] duration-150 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
        />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          data-slot="side-panel"
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex h-full w-full flex-col border-l border-[var(--border-strong)] bg-[var(--surface)] shadow-[var(--shadow)] outline-none duration-200 sm:max-w-[720px] data-open:animate-in data-open:slide-in-from-right data-closed:animate-out data-closed:slide-out-to-right",
            className
          )}
        >
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/**
 * The top of a panel view: a back button when the view was opened from
 * another one, the close button, then the mark, title and description.
 */
export function SidePanelHeader({
  title,
  description,
  mark,
  onBack,
  backLabel = "Back",
}: {
  title: ReactNode
  description?: ReactNode
  /** A small tile above the title, such as the item's icon. */
  mark?: ReactNode
  /** Shows a back button that returns to the view this one was opened from. */
  onBack?: () => void
  backLabel?: string
}) {
  return (
    <header data-slot="side-panel-header" className="flex shrink-0 flex-col gap-4 px-6 pt-5 pb-2">
      <div className="flex min-h-[30px] items-center justify-between gap-3">
        {onBack ? (
          <button
            className="-ml-2 inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] px-2 text-action text-puffle-muted transition-colors hover:bg-[var(--hover)] hover:text-puffle"
            onClick={onBack}
            type="button"
          >
            <ArrowLeftIcon aria-hidden className="size-4" />
            {backLabel}
          </button>
        ) : (
          mark && (
            <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--border)] bg-[var(--raised)] text-puffle-muted [&_svg]:size-4">
              {mark}
            </span>
          )
        )}
        <DialogPrimitive.Close aria-label="Close" className="sheet-close ml-auto cursor-pointer">
          <XIcon aria-hidden />
        </DialogPrimitive.Close>
      </div>
      <div className="flex min-w-0 flex-col gap-1.5">
        <DialogPrimitive.Title className="break-words text-section-title text-puffle">{title}</DialogPrimitive.Title>
        {description && <div className="text-body text-puffle-muted">{description}</div>}
      </div>
    </header>
  )
}

/** The scrolling middle of a panel view. Sections inside it are spaced apart evenly. */
export function SidePanelBody({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div data-slot="side-panel-body" className={cn("flex min-h-0 flex-1 flex-col gap-7 overflow-y-auto px-6 pt-4 pb-6 [scrollbar-gutter:stable]", className)}>
      {children}
    </div>
  )
}

/** The actions pinned under a panel view, apart from the content that scrolls. */
export function SidePanelFooter({ children }: { children: ReactNode }) {
  return (
    <footer
      data-slot="side-panel-footer"
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-6 py-4"
    >
      {children}
    </footer>
  )
}

/** One titled group inside a panel view, such as "Setup" or "Skill file". */
export function SidePanelSection({
  title,
  meta,
  action,
  children,
}: {
  title: ReactNode
  /** A short note beside the title, smaller and lighter than it. */
  meta?: ReactNode
  /** Controls aligned to the right of the title. */
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section data-slot="side-panel-section" className="flex min-w-0 flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="shrink-0 text-item-title text-puffle">{title}</h3>
          {meta && <span className="min-w-0 truncate text-caption text-puffle-muted">{meta}</span>}
        </div>
        {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
      </div>
      {children}
    </section>
  )
}
