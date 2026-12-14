"use client"

import * as React from "react"
import { LoaderIcon, XIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export type InfoAlertVariant = "info" | "success" | "warning" | "error" | "default"

export interface InfoAlertDialogProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** Title text or custom React node */
  title?: React.ReactNode
  /** Subtitle text or custom React node */
  subtitle?: React.ReactNode
  /** Description text or custom React node (shown alongside buttons in standard layout) */
  description?: React.ReactNode
  /** Visual theme variant */
  variant?: InfoAlertVariant
  /** Primary button visual style variant ('primary' = white button with black text, 'error' = dark red with red border, 'default' = dark button) */
  acceptVariant?: "primary" | "error" | "default"
  /** Icon rendered to the left of the title in the header */
  icon?: React.ReactNode | false
  /** Whether to show the top-right close 'X' button */
  showCloseButton?: boolean
  /** Status badge / tag text or element (e.g. 'not_configured') */
  status?: React.ReactNode
  /** Alias for status badge */
  badge?: React.ReactNode
  /** Section heading (e.g. 'What Puffle can do') */
  sectionTitle?: React.ReactNode
  /** Section content / description */
  sectionContent?: React.ReactNode
  /** Footnote text placed next to action button in footer */
  footerNote?: React.ReactNode
  /** Primary action button label. Pass null to hide. */
  acceptLabel?: string | null
  /** Callback fired when primary action button is clicked */
  onAccept?: () => void | Promise<void>
  /** Cancel action button label. Pass null to hide. */
  cancelLabel?: string | null
  /** Callback fired when cancel button is clicked. Defaults to onClose */
  onCancel?: () => void
  /** Callback fired when dialog is closed/dismissed */
  onClose?: () => void
  /** Auto-close countdown duration in seconds (optional). Set to 0 or null to disable */
  autoCloseSeconds?: number | null
  /** Custom text template for auto-close message */
  autoCloseMessage?: (remaining: number) => React.ReactNode
  /** Whether hovering over the alert pauses the auto-close countdown */
  pauseOnHover?: boolean
  /** Controlled open state */
  open?: boolean
  /** Default open state if uncontrolled */
  defaultOpen?: boolean
  /** Whether to render as a modal with backdrop scrim */
  modal?: boolean
  /** Additional class name for outer wrapper */
  className?: string
  /** Custom body node rendered between header and footer */
  body?: React.ReactNode
  /** Custom children if replacing default action buttons or body */
  children?: React.ReactNode
}

export function InfoAlertDialog({
  title = "Delete this agent?",
  subtitle,
  description = "This permanently deletes the agent and any in-progress runs.",
  variant = "error",
  acceptVariant,
  icon,
  showCloseButton = true,
  status,
  badge,
  sectionTitle,
  sectionContent,
  footerNote,
  acceptLabel = "delete",
  onAccept,
  cancelLabel = "cancel",
  onCancel,
  onClose,
  autoCloseSeconds = null,
  autoCloseMessage,
  pauseOnHover = true,
  open: controlledOpen,
  defaultOpen = true,
  modal = false,
  className,
  body,
  children,
  ...props
}: InfoAlertDialogProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen

  const [timeLeft, setTimeLeft] = React.useState<number>(
    typeof autoCloseSeconds === "number" && autoCloseSeconds > 0
      ? autoCloseSeconds
      : 0
  )
  const [isPaused, setIsPaused] = React.useState(false)
  const [isAccepting, setIsAccepting] = React.useState(false)

  const handleDismiss = React.useCallback(() => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(false)
    }
    onClose?.()
  }, [controlledOpen, onClose])

  const handleCancelClick = () => {
    if (onCancel) {
      onCancel()
    }
    handleDismiss()
  }

  // Reset timer when autoCloseSeconds changes or when dialog reopens
  React.useEffect(() => {
    if (typeof autoCloseSeconds === "number" && autoCloseSeconds > 0 && isOpen) {
      setTimeLeft(autoCloseSeconds)
    }
  }, [autoCloseSeconds, isOpen])

  // Countdown timer logic
  React.useEffect(() => {
    if (!isOpen || typeof autoCloseSeconds !== "number" || autoCloseSeconds <= 0) {
      return
    }

    if (isPaused) return

    const timer = setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          clearInterval(timer)
          handleDismiss()
          return 0
        }
        return prev - 1
      })
    }, 1000)

    return () => clearInterval(timer)
  }, [isOpen, autoCloseSeconds, isPaused, handleDismiss])

  const handleAcceptClick = async () => {
    if (!onAccept) {
      handleDismiss()
      return
    }
    try {
      setIsAccepting(true)
      await onAccept()
      handleDismiss()
    } finally {
      setIsAccepting(false)
    }
  }

  if (!isOpen) return null

  const effectiveStatus = status ?? badge
  const effectiveAcceptVariant =
    acceptVariant ?? (variant === "error" ? "error" : variant === "info" ? "primary" : "default")

  const isRichLayout = Boolean(sectionTitle || footerNote || body || effectiveStatus)

  const alertContent = (
    <div
      role="alertdialog"
      aria-modal={modal}
      onMouseEnter={() => pauseOnHover && setIsPaused(true)}
      onMouseLeave={() => pauseOnHover && setIsPaused(false)}
      className={cn(
        "confirm-dialog relative flex w-full max-w-[420px] flex-col gap-2 animate-in fade-in-0 zoom-in-95 duration-150 select-none",
        className
      )}
      {...props}
    >
      {/* Dialog Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {icon && (
            <div className="shrink-0 flex items-center justify-center">
              {icon}
            </div>
          )}
          <h2 className="truncate text-section-title text-[var(--text)]">
            {title}
          </h2>
        </div>

        {showCloseButton && (
          <button
            type="button"
            aria-label="Close dialog"
            onClick={handleDismiss}
            className="sheet-close ml-auto"
          >
            <XIcon className="size-4" />
          </button>
        )}
      </div>

      {/* Subtitle / Description text if present */}
      {subtitle && (
        <p className="text-body text-puffle-muted">
          {subtitle}
        </p>
      )}

      {/* Status Badge */}
      {effectiveStatus && (
        <div className="text-caption font-mono text-red-600 dark:text-[#f87171] select-none">
          {effectiveStatus}
        </div>
      )}

      {/* Custom Body Content if provided */}
      {body}

      {/* Section Block (e.g. "What Puffle can do") */}
      {sectionTitle && (
        <div className="flex flex-col gap-1.5 pt-0.5">
          <div className="border-b border-neutral-200 dark:border-[var(--puffle-border)] pb-1.5 w-fit min-w-[125px]">
            <h3 className="text-action text-neutral-900 dark:text-white">
              {sectionTitle}
            </h3>
          </div>
          {sectionContent && (
            <p className="text-caption text-neutral-600 dark:text-[color:var(--puffle-text-muted)] pt-0.5">
              {sectionContent}
            </p>
          )}
        </div>
      )}


      {/* Bottom Row / Footer Actions */}
      {isRichLayout ? (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 mt-auto">
          {footerNote && (
            <p className="text-neutral-500 dark:text-[color:var(--puffle-text-muted)] text-caption">
              {footerNote}
            </p>
          )}

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            {children ? (
              children
            ) : (
              <>
                {cancelLabel && (
                  <button
                    type="button"
                    onClick={handleCancelClick}
                    disabled={isAccepting}
                    className="button"
                  >
                    {cancelLabel}
                  </button>
                )}

                {acceptLabel && (
                  effectiveAcceptVariant === "error" ? (
                    <button
                        type="button"
                        onClick={handleAcceptClick}
                        disabled={isAccepting}
                        className="button danger"
                      >
                        {isAccepting ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          acceptLabel
                        )}
                      </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleAcceptClick}
                      disabled={isAccepting}
                      className={cn(
                        "button",
                        effectiveAcceptVariant === "primary" && "primary"
                      )}
                    >
                      {isAccepting ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        acceptLabel
                      )}
                    </button>
                  )
                )}
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3">
          {description ? (
            <p className="text-neutral-500 dark:text-[color:var(--puffle-text-muted)] text-caption truncate shrink min-w-0">
              {description}
            </p>
          ) : null}

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            {children ? (
              children
            ) : (
              <>
                {cancelLabel && (
                  <button
                    type="button"
                    onClick={handleCancelClick}
                    disabled={isAccepting}
                    className="button"
                  >
                    {cancelLabel}
                  </button>
                )}

                {acceptLabel && (
                  effectiveAcceptVariant === "error" ? (
                    <button
                        type="button"
                        onClick={handleAcceptClick}
                        disabled={isAccepting}
                        className="button danger"
                      >
                        {isAccepting ? (
                          <LoaderIcon className="size-3.5 animate-spin" />
                        ) : (
                          acceptLabel
                        )}
                      </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleAcceptClick}
                      disabled={isAccepting}
                      className={cn(
                        "button",
                        effectiveAcceptVariant === "primary" && "primary"
                      )}
                    >
                      {isAccepting ? (
                        <LoaderIcon className="size-3.5 animate-spin" />
                      ) : (
                        acceptLabel
                      )}
                    </button>
                  )
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Auto-close timer indicator if configured */}
      {typeof autoCloseSeconds === "number" && autoCloseSeconds > 0 && timeLeft > 0 && (
        <div className="text-neutral-500 dark:text-[color:var(--puffle-text-muted)] pt-1 text-center text-caption">
          {autoCloseMessage ? (
            autoCloseMessage(timeLeft)
          ) : (
            <span>
              Closing in <span className="text-neutral-700 dark:text-[color:var(--puffle-text-soft)] tabular-nums font-mono">{timeLeft}s</span>
            </span>
          )}
        </div>
      )}
    </div>
  )

  if (modal) {
    return (
      <div
        className="confirm-scrim animate-in fade-in-0 duration-150"
        onClick={handleDismiss}
      >
        <div onClick={(e) => e.stopPropagation()} className={cn("w-full max-w-[580px] flex justify-center", className)}>
          {alertContent}
        </div>
      </div>
    )
  }

  return alertContent
}

export default InfoAlertDialog
