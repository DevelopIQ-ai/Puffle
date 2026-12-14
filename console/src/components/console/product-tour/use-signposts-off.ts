"use client";

import { useCallback, useEffect, useState } from "react";

const STORAGE_PREFIX = "puffle:tour-signposts-off";

function read(key: string, round: number): boolean {
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}:${key}`) === String(round);
  } catch {
    return false;
  }
}

/**
 * Whether this person closed an Up next tip on the sidebar, which stops them
 * for good this round. Remembered in this browser, for this person and
 * workspace; each page's own tip still shows when they get there. With no
 * key, as while previewing, it lasts only until the page is reloaded, so a
 * preview starts afresh every time.
 */
export function useSignpostsOff(key: string | null, round: number): { off: boolean; turnOff: () => void } {
  const [off, setOff] = useState(false);
  useEffect(() => {
    setOff(key !== null && read(key, round));
  }, [key, round]);
  const turnOff = useCallback(() => {
    setOff(true);
    if (key === null) return;
    try {
      window.localStorage.setItem(`${STORAGE_PREFIX}:${key}`, String(round));
    } catch {
      // A refused browser store only means the sidebar tips come back on the next visit.
    }
  }, [key, round]);
  return { off, turnOff };
}
