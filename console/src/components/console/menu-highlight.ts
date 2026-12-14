"use client";

import { useEffect, useRef } from "react";

/**
 * Moves a menu's highlight one row with the arrow keys, wrapping at either end,
 * and brings that row into view. Only the keyboard scrolls: a row the pointer
 * moved onto is already in view, and scrolling to it would slide the list under
 * the pointer.
 */
export function stepHighlight(current: number, key: "ArrowDown" | "ArrowUp", count: number, rowIdPrefix: string): number {
  const next = (Math.min(current, count - 1) + (key === "ArrowDown" ? 1 : count - 1)) % count;
  document.getElementById(`${rowIdPrefix}-${next}`)?.scrollIntoView?.({ block: "nearest" });
  return next;
}

/** Scrolls a menu's list back to its top whenever what it lists changes, where the highlight starts again. */
export function useListTop<T extends HTMLElement>(contents: unknown) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (ref.current !== null) ref.current.scrollTop = 0;
  }, [contents]);
  return ref;
}
