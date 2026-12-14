"use client"

import * as React from "react"
import { CopyIcon } from "@/components/ui/icons"
import { useToast } from "@/components/ui/toast-indicator"
import { cn } from "@/lib/utils"

/** The square icon-only style shared by the copy and open buttons in connection windows. */
export const iconActionClassName =
  "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[var(--puffle-radius-md)] text-puffle-muted transition-colors hover:bg-[var(--puffle-chip)] hover:text-puffle focus-visible:bg-[var(--puffle-chip)] focus-visible:outline-none [&>svg]:size-3.5"

/** Copies text, falling back to a selection copy where the clipboard API is refused. */
export async function copyText(value: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // Some embedded browsers expose the API but deny it. The selection-based
    // fallback below still works when the click itself grants copy access.
  }
  const field = document.createElement("textarea")
  field.value = value
  field.setAttribute("readonly", "")
  field.style.position = "fixed"
  field.style.opacity = "0"
  document.body.append(field)
  field.select()
  try {
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    field.remove()
  }
}

/**
 * A copy button that is only its icon. What was copied is confirmed by the
 * console's toast ("Code copied"), so the button itself never changes size.
 */
export function CopyIconButton({ value, label, className }: {
  value: string
  /** What is copied, as a person names it: "code", "link", "redirect URL". */
  label: string
  className?: string
}) {
  const { showToast } = useToast()
  const named = label.charAt(0).toUpperCase() + label.slice(1)
  return (
    <button
      aria-label={`Copy ${label}`}
      className={cn(iconActionClassName, className)}
      onClick={() => {
        void copyText(value).then((copied) => {
          showToast(copied ? `${named} copied` : `Couldn't copy the ${label}. Select it and copy it instead.`, copied ? "success" : "error")
        })
      }}
      title={`Copy ${label}`}
      type="button"
    >
      <CopyIcon aria-hidden />
    </button>
  )
}
