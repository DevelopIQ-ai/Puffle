"use client";

import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

/** Clearance kept from the top of the viewport, which also clears the chat's top bar. */
const TOP_CLEARANCE = 56;
const GAP = 8;
/** The shortest a menu gets, so a few rows always show. */
const MIN_HEIGHT = 140;

/**
 * How tall a menu above the composer may be. It opens above the composer
 * everywhere; where the composer sits high on the page, as on a new chat, the
 * menu is shorter so it stays on screen and scrolls instead. The room is read
 * again whenever it can change while the menu is open: the composer growing
 * with the draft, the page scrolling, the window resizing, and the visible
 * viewport shrinking under a phone's keyboard.
 */
export function usePopoverHeight<T extends HTMLElement>(preferredHeight = 360) {
  const ref = useRef<T>(null);
  const [maxHeight, setMaxHeight] = useState(preferredHeight);

  useLayoutEffect(() => {
    const anchor = ref.current?.offsetParent;
    if (!(anchor instanceof HTMLElement)) return;
    const measure = () => {
      // The visible viewport starts lower than the layout one while a phone's keyboard pans the page.
      const viewportTop = window.visualViewport?.offsetTop ?? 0;
      const room = anchor.getBoundingClientRect().top - viewportTop - TOP_CLEARANCE - GAP;
      setMaxHeight(Math.min(preferredHeight, Math.max(room, MIN_HEIGHT)));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(anchor);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [preferredHeight]);

  return { ref, style: { maxHeight } satisfies CSSProperties };
}
