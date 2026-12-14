"use client";

import { useEffect, useState } from "react";

import type { ConsoleView } from "@/lib/console-routes";

const STORAGE_PREFIX = "puffle:tour-visited";

function read(key: string, round: number): ConsoleView[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(`${STORAGE_PREFIX}:${key}`) ?? "null");
    if (typeof value !== "object" || value === null) return [];
    const { round: storedRound, views } = value as { round?: unknown; views?: unknown };
    return storedRound === round && Array.isArray(views) ? views.filter((view): view is ConsoleView => typeof view === "string") : [];
  } catch {
    return [];
  }
}

/**
 * The pages this person has opened this round, so Up next moves past them and
 * their sidebar dots go. Remembered in this browser, for this person and
 * workspace; with no key, as while previewing, only until the page reloads.
 */
export function useVisitedPages(key: string | null, round: number, view: ConsoleView): ReadonlySet<ConsoleView> {
  const [visited, setVisited] = useState<ReadonlySet<ConsoleView>>(() => new Set());

  useEffect(() => {
    setVisited(new Set(key === null ? [] : read(key, round)));
  }, [key, round]);

  useEffect(() => {
    setVisited((current) => {
      if (current.has(view)) return current;
      const next = new Set([...current, view]);
      if (key !== null) {
        try {
          window.localStorage.setItem(`${STORAGE_PREFIX}:${key}`, JSON.stringify({ round, views: [...next] }));
        } catch {
          // A refused browser store only means Up next may point at a page opened before.
        }
      }
      return next;
    });
  }, [key, round, view]);

  return visited;
}
