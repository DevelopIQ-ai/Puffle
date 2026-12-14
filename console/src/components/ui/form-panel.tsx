import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

export interface FormPanelProps {
  /** Heading shown above the framed card, e.g. "Details". */
  title?: ReactNode
  /** Optional control aligned with the heading. */
  action?: ReactNode
  className?: string
  /** Classes for the inner panel that holds the fields. */
  contentClassName?: string
  children: ReactNode
}

/**
 * A titled group of form fields on one plain card. Stack several panels to
 * split a long form into sections.
 */
export function FormPanel({ title, action, className, contentClassName, children }: FormPanelProps) {
  return (
    <section data-slot="form-panel" className={cn("space-y-2", className)}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-3 px-0.5">
          {title && (
            <h2 className="text-section-title text-[#3F3F3F] dark:text-foreground">
              {title}
            </h2>
          )}
          {action}
        </div>
      )}
      <div
        className={cn(
          "space-y-4 rounded-[12px] border border-[var(--puffle-panel-border)] bg-[var(--puffle-panel)] p-3.5 shadow-[var(--puffle-panel-shadow)] sm:p-4 dark:border-0",
          contentClassName,
        )}
      >
        {children}
      </div>
    </section>
  )
}
