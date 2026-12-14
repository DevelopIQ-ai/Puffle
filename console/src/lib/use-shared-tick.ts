"use client";

import { useEffect, useState } from "react";

/**
 * One beat for everything that rotates on screen.
 *
 * Each mark used to keep its own timer at its own period, so a page of them
 * changed at twenty different moments and read as flicker rather than as one
 * thing happening. They now share this: the beat is the same for all of them,
 * and which option a mark is showing at that beat is still its own.
 *
 * The timer exists only while something is subscribed, and never while the tab
 * is in the background or the reader has asked for less motion.
 */
const subscribers = new Set<(tick: number) => void>();
let timer: number | null = null;
let tick = 0;

function quiet(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function beat(period: number) {
  if (timer !== null || subscribers.size === 0) return;
  timer = window.setInterval(() => {
    // A tab nobody is looking at has nothing to animate.
    if (document.hidden) return;
    tick += 1;
    for (const notify of subscribers) notify(tick);
  }, period);
}

function stop() {
  if (timer === null || subscribers.size > 0) return;
  window.clearInterval(timer);
  timer = null;
}

/** The shared beat, or a still 0 when this one should not be moving. */
export function useSharedTick(enabled: boolean, period: number): number {
  const [current, setCurrent] = useState(tick);
  useEffect(() => {
    if (!enabled || quiet()) return;
    subscribers.add(setCurrent);
    beat(period);
    return () => {
      subscribers.delete(setCurrent);
      stop();
    };
  }, [enabled, period]);
  return enabled ? current : 0;
}
