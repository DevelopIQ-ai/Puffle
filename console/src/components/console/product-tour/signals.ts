"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import type { SetupStepId } from "@/lib/console-api";

/**
 * How the console tells Getting started that the person just did a Setup
 * step, like saving instructions. Setup only says whether a step has ever been
 * done, so on a replay, where it was done long ago, this is the only way the
 * journey learns it was done again.
 */
const TOUR_PROGRESS_EVENT = "puffle:tour-progress";

/** Announces that the person just finished this Setup step, wherever they did it. */
export function announceTourProgress(step: SetupStepId) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<SetupStepId>(TOUR_PROGRESS_EVENT, { detail: step }));
}

/** The Setup steps announced as done since the page loaded, or since `reset`. */
export function useAnnouncedProgress(): { done: ReadonlySet<SetupStepId>; reset: () => void } {
  const [done, setDone] = useState<ReadonlySet<SetupStepId>>(() => new Set());
  useEffect(() => {
    const listen = (event: Event) => {
      const step = (event as CustomEvent<SetupStepId>).detail;
      setDone((current) => current.has(step) ? current : new Set([...current, step]));
    };
    window.addEventListener(TOUR_PROGRESS_EVENT, listen);
    return () => window.removeEventListener(TOUR_PROGRESS_EVENT, listen);
  }, []);
  const reset = useCallback(() => setDone(new Set()), []);
  return useMemo(() => ({ done, reset }), [done, reset]);
}
