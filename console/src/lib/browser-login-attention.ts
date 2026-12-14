import { useEffect, useRef } from "react";

export const CARD_ATTENTION_MS = 30 * 60_000;

export function lookingAtCard(now: number, lastActivityAt: number, tabVisible: boolean): boolean {
  return tabVisible && now - lastActivityAt < CARD_ATTENTION_MS;
}

export function useLastActivity(onTouch?: () => void): { readonly current: number } {
  const lastActivityAt = useRef(Date.now());
  const callback = useRef(onTouch);
  callback.current = onTouch;
  useEffect(() => {
    const touch = () => { lastActivityAt.current = Date.now(); callback.current?.(); };
    const events = ["pointerdown", "pointermove", "keydown", "touchstart", "scroll"] as const;
    for (const name of events) window.addEventListener(name, touch, { passive: true });
    const returned = () => { if (document.visibilityState === "visible") touch(); };
    document.addEventListener("visibilitychange", returned);
    return () => {
      for (const name of events) window.removeEventListener(name, touch);
      document.removeEventListener("visibilitychange", returned);
    };
  }, []);
  return lastActivityAt;
}
