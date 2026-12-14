"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { dismissProductTourHints, getProductTour } from "@/lib/console-api";
import { productTourNextRound, productTourRestartId, productTourRound, productTourStoredIds } from "@/lib/product-tour";
import type { TourPreview } from "./preview";

/** What this person has done in the journey, as stored for them. */
export interface StoredJourney {
  canManage: boolean;
  /** 0 for the journey as a new sign-up, then one more for each restart. */
  round: number;
  /** What this person closed or passed in this round. */
  dismissed: ReadonlySet<string>;
}

/**
 * This person's journey in this workspace, read from and saved to
 * `/api/tour`. Nothing is saved while previewing, so the journey can be walked
 * again and again. Null until it has loaded for `key`.
 */
export function useStoredJourney(key: string | null, preview: TourPreview | null): {
  stored: StoredJourney | null;
  /** Stores tips as closed, or steps as passed, for good. */
  dismiss: (ids: readonly string[]) => void;
  /** Starts a new round with nothing closed; earlier rounds stay stored as they were. Returns whether it did. */
  restart: () => boolean;
} {
  const [state, setState] = useState<(StoredJourney & { key: string }) | null>(null);
  // The latest stored state, for saving without waiting for a render.
  const latest = useRef<StoredJourney>({ canManage: false, round: 0, dismissed: new Set() });

  useEffect(() => {
    if (key === null) return;
    let active = true;
    void getProductTour()
      .then((tour) => {
        if (!active) return;
        const read = productTourRound(tour.dismissed);
        const journey: StoredJourney = {
          canManage: preview === "admin" ? true : preview === "member" ? false : tour.canManage,
          round: preview === null ? read.round : 0,
          dismissed: preview === null ? read.dismissed : new Set()
        };
        latest.current = journey;
        setState({ key, ...journey });
      })
      // Tips are a courtesy: a failed read leaves the console exactly as it was.
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [key, preview]);

  const save = useCallback((ids: readonly string[]) => {
    if (preview === null) void dismissProductTourHints(ids).catch(() => undefined);
  }, [preview]);

  const dismiss = useCallback((ids: readonly string[]) => {
    const fresh = ids.filter((id) => !latest.current.dismissed.has(id));
    if (fresh.length === 0) return;
    latest.current = { ...latest.current, dismissed: new Set([...latest.current.dismissed, ...fresh]) };
    setState((current) => current === null ? current : { ...current, dismissed: latest.current.dismissed });
    save(productTourStoredIds(fresh, latest.current.round));
  }, [save]);

  const restart = useCallback(() => {
    const round = productTourNextRound(latest.current.round);
    if (round === null) return false;
    save([productTourRestartId(round)]);
    latest.current = { ...latest.current, round, dismissed: new Set() };
    setState((current) => current === null ? current : { ...current, round, dismissed: new Set() });
    return true;
  }, [save]);

  const stored = state !== null && state.key === key ? state : null;
  return { stored, dismiss, restart };
}
