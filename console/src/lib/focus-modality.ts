"use client";

import { useEffect } from "react";

/** Keys that move focus or act on it: pressing one means the keyboard is driving. */
export const KEYBOARD_NAVIGATION_KEYS: ReadonlySet<string> = new Set([
  " ",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "End",
  "Enter",
  "Escape",
  "Home",
  "Tab"
]);

/**
 * Records on <html> whether the keyboard or a pointer last drove the page, as
 * `data-focus-modality`. A menu, popover or dialog that closes hands focus back
 * to its trigger by script, and the browser then often draws a keyboard focus
 * ring even though it was clicked shut; globals.css hides those rings while a
 * pointer is driving.
 */
export function useFocusModality(): void {
  useEffect(() => {
    const root = document.documentElement;
    const onKeyDown = (event: KeyboardEvent) => {
      if (KEYBOARD_NAVIGATION_KEYS.has(event.key)) root.dataset.focusModality = "keyboard";
    };
    const onPointerDown = () => {
      root.dataset.focusModality = "pointer";
    };
    // Capture, so a component that stops propagation still reports the input.
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      delete root.dataset.focusModality;
    };
  }, []);
}
