"use client"

import type { ReactNode } from "react"
import { DialogActions } from "@/components/ui/dialog-actions"
import { Modal } from "@/components/ui/modal"
import { ErrorText } from "@/components/ui/typography"

/**
 * Asks before something that cannot be undone, and reports it when the answer
 * could not be carried out.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  tone = "default",
  busy = false,
  error,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  confirmLabel: ReactNode
  cancelLabel?: string
  onConfirm: () => void
  tone?: "default" | "primary" | "danger"
  busy?: boolean
  error?: string | null
}) {
  if (!open) return null
  return (
    <Modal description={description} layout="stack" onClose={() => onOpenChange(false)} title={title}>
        {error && <ErrorText role="alert">{error}</ErrorText>}
        <DialogActions
          cancelLabel={cancelLabel}
          confirmLabel={confirmLabel}
          disabled={busy}
          onCancel={() => onOpenChange(false)}
          onConfirm={onConfirm}
          tone={tone}
        />
    </Modal>
  )
}
