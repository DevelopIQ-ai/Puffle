"use client";

import { useEffect, useState, type RefObject } from "react";

/** How far outside the viewport still counts as near it. */
const MARGIN = "400px";

/**
 * One observer for everything that asks. A page with hundreds of small
 * animating marks used to make one IntersectionObserver each, and the browser
 * recomputes every one of them as the page scrolls, which is exactly the work
 * that makes a long list feel heavy under the finger.
 */
let observer: IntersectionObserver | null = null;
const watchers = new Map<Element, (near: boolean) => void>();

function shared(): IntersectionObserver {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting);
    },
    { rootMargin: MARGIN },
  );
  return observer;
}

/** Whether the element is on screen or nearly on screen. */
export function useNearViewport(ref: RefObject<Element | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null || typeof IntersectionObserver === "undefined") return;
    watchers.set(element, setNear);
    shared().observe(element);
    return () => {
      watchers.delete(element);
      observer?.unobserve(element);
    };
  }, [ref]);
  return near;
}
