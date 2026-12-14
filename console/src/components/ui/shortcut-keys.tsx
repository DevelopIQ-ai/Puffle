"use client"

import type { ComponentProps } from "react"
import { KEYBOARD_SHORTCUTS, shortcutText, type ShortcutId } from "@/lib/keyboard-shortcuts"
import { useShortcutPlatform } from "@/lib/use-keyboard-shortcut"
import { cn } from "@/lib/utils"

export interface ShortcutKeysProps extends Omit<ComponentProps<"kbd">, "children"> {
  shortcut: ShortcutId
}

/**
 * A shortcut spelled the way the reader's keyboard is labelled: ⇧⌘O on a mac,
 * Ctrl+Shift+O elsewhere. Nothing renders until the platform is known, so the
 * server never prints one platform's keys to the other.
 */
export function ShortcutKeys({ shortcut, className, ...props }: ShortcutKeysProps) {
  const platform = useShortcutPlatform()
  if (platform === null) return null
  return (
    <kbd
      data-slot="shortcut-keys"
      className={cn("font-sans text-caption text-muted-foreground", className)}
      {...props}
    >
      {shortcutText(KEYBOARD_SHORTCUTS[shortcut], platform)}
    </kbd>
  )
}
