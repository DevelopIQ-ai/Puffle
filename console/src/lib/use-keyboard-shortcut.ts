"use client";

import { useEffect, useEffectEvent, useSyncExternalStore } from "react";
import { KEYBOARD_SHORTCUTS, matchesShortcut, shortcutAria, shortcutPlatform, type ShortcutId, type ShortcutPlatform } from "./keyboard-shortcuts";

// Anything modal on screen: Radix dialogs and popovers, the console's own
// Modal and alert dialogs, and a native <dialog>.
const OPEN_DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';

// The platform never changes under a page, so there is nothing to subscribe to.
const subscribeToNothing = () => () => undefined;

/**
 * The reader's platform, or null during server render and hydration, so what
 * the server printed and what the client first paints always agree.
 */
export function useShortcutPlatform(): ShortcutPlatform | null {
  return useSyncExternalStore(subscribeToNothing, () => shortcutPlatform(navigator), () => null);
}

/** The `aria-keyshortcuts` value for a control that a shortcut also triggers. */
export function useShortcutAria(id: ShortcutId): string | undefined {
  const platform = useShortcutPlatform();
  return platform === null ? undefined : shortcutAria(KEYBOARD_SHORTCUTS[id], platform);
}

/**
 * Run `onTrigger` when the shortcut is pressed anywhere in the page. A held
 * key's repeats, an IME composition and a keydown something closer already
 * handled are left alone, and so is every shortcut while a dialog is open: the
 * dialog owns the keyboard, and a shortcut would change the page behind it.
 */
export function useKeyboardShortcut(id: ShortcutId, onTrigger: () => void, enabled = true): void {
  const trigger = useEffectEvent(onTrigger);
  useEffect(() => {
    if (!enabled) return;
    const shortcut = KEYBOARD_SHORTCUTS[id];
    const platform = shortcutPlatform(navigator);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (document.querySelector(OPEN_DIALOG) !== null) return;
      if (!matchesShortcut(event, shortcut, platform)) return;
      event.preventDefault();
      trigger();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [id, enabled]);
}
