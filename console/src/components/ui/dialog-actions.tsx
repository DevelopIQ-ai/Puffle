import type { ReactNode } from "react"
import { formButtonClass, formDangerButtonClass, formPrimaryButtonClass } from "@/components/ui/form-control"
import { cn } from "@/lib/utils"

/** Cancel reads in the text colour, not the muted grey of other outline buttons. */
const cancelButtonClass = cn(formButtonClass, "text-foreground dark:text-foreground")

/**
 * The row of buttons that closes a dialog: the way out on the left, the thing
 * the dialog is for on the right.
 */
export function DialogActions({
  cancelLabel = "Cancel",
  onCancel,
  confirmLabel,
  onConfirm,
  tone = "default",
  disabled = false,
  children,
}: {
  cancelLabel?: string
  onCancel: () => void
  confirmLabel?: ReactNode
  onConfirm?: () => void
  /** "danger" for an action that destroys something, "primary" for the filled one. */
  tone?: "default" | "primary" | "danger"
  disabled?: boolean
  children?: ReactNode
}) {
  return (
    <div className="dialog-actions flex justify-end gap-2">
      <button className={cancelButtonClass} data-variant="outline" disabled={disabled} onClick={onCancel} type="button">
        {cancelLabel}
      </button>
      {children}
      {confirmLabel !== undefined && (
        <button
          className={tone === "primary" ? formPrimaryButtonClass : tone === "danger" ? formDangerButtonClass : formButtonClass}
          disabled={disabled}
          onClick={onConfirm}
          type="button"
        >
          {confirmLabel}
        </button>
      )}
    </div>
  )
}
