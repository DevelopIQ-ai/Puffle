import { useCallback, useInsertionEffect, useRef } from "react";

/**
 * A function that keeps one identity for the component's life and always
 * calls the latest `callback`, so a handler passed to a memoized child does
 * not re-render it. Call it from events and effects, never during render.
 */
export function useStableCallback<Args extends unknown[], Result>(callback: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useRef(callback);
  useInsertionEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
}
