"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { ProductTourTarget } from "@/lib/product-tour";
import { findTarget, somethingElseIsOpen, visible, type FoundTarget } from "./page";

/**
 * The small hooks the tips are built from: watching the page, timing, and the
 * text boxes a tip points at. Each does one thing and is named for it.
 */

/** How often the page is read again for what a tip points at. */
const PAGE_TICK_MS = 250;
/**
 * How long an anchor that appears after the tip has to hold still before the
 * tip is pinned to it. One already on screen when the tip opens is pinned at
 * once.
 */
const ANCHOR_SETTLE_MS = 500;
/** How long a tip has to be on screen before leaving its page counts as seeing it. */
const SEEN_AFTER_MS = 1_500;
/** How long after a reply lands before a tip about what comes next appears. */
const CHAT_SETTLE_MS = 400;

/**
 * True once the open chat has stopped working and stayed stopped for a moment,
 * so a tip about what comes next waits until the reply has been read.
 */
export function useChatSettled(chatOpen: boolean, chatWorking: boolean): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    setSettled(false);
    if (!chatOpen || chatWorking) return;
    const timer = window.setTimeout(() => setSettled(true), CHAT_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [chatOpen, chatWorking]);
  return settled;
}

/**
 * Counts a hint as seen once it has been on screen for a moment and the person
 * then leaves its page, so walking away does not bring it back later. Only
 * leaving counts: a page swapping its loading drawing for real content hides
 * the hint for an instant, and that must not use it up.
 */
export function useSeenOnLeave(visibleNow: boolean, onSeen: () => void) {
  const onSeenRef = useRef(onSeen);
  onSeenRef.current = onSeen;
  const shownFor = useRef(0);
  const shownSince = useRef<number | null>(null);

  useEffect(() => {
    if (!visibleNow) return;
    shownSince.current = Date.now();
    return () => {
      if (shownSince.current !== null) shownFor.current += Date.now() - shownSince.current;
      shownSince.current = null;
    };
  }, [visibleNow]);

  useEffect(() => () => {
    const total = shownFor.current + (shownSince.current === null ? 0 : Date.now() - shownSince.current);
    if (total >= SEEN_AFTER_MS) onSeenRef.current();
  }, []);
}

// ---- One clock for every tip ------------------------------------------------
// The page changes under the tips without telling them: a dialog opens, a
// toast lands, a list finishes loading. Every tip reads the page again on one
// shared tick, which runs only while something is listening.
const pageListeners = new Set<() => void>();
let pageTimer: number | undefined;

/** Calls `listener` on every page tick until the returned function is called. */
function onPageTick(listener: () => void): () => void {
  pageListeners.add(listener);
  if (pageTimer === undefined) {
    pageTimer = window.setInterval(() => {
      for (const each of pageListeners) each();
    }, PAGE_TICK_MS);
  }
  return () => {
    pageListeners.delete(listener);
    if (pageListeners.size === 0 && pageTimer !== undefined) {
      window.clearInterval(pageTimer);
      pageTimer = undefined;
    }
  };
}

/**
 * Something read off the page, kept current on the page tick. `read` returns
 * a plain value, like a boolean or a number, so an unchanged page renders
 * nothing new.
 */
function usePageValue<T extends boolean | number>(read: () => T, whileRendering: T): T {
  return useSyncExternalStore(onPageTick, read, () => whileRendering);
}

/** Whether a dialog, sheet or menu is open, checked as the page changes. */
export function useSomethingElseOpen(): boolean {
  return usePageValue(somethingElseIsOpen, false);
}

/** Whether any of these targets, other than a card in the corner, is on screen, checked as the page changes. */
export function useTargetOnScreen(targets: readonly ProductTourTarget[]): boolean {
  const read = useCallback(() => findTarget(targets) !== null, [targets]);
  return usePageValue(read, false);
}

/** Whether something marked with this `data-tour` is on screen, checked as the page changes. */
export function useAnchorOnScreen(anchor: string | null): boolean {
  const read = useCallback(() => anchor !== null && findTarget([{ anchor, title: "", body: "" }]) !== null, [anchor]);
  return usePageValue(read, false);
}

/**
 * Which of these tips is the first with something on screen to show at, a
 * card in the corner always counting, checked as the page changes; -1 when
 * none is.
 */
export function useFirstShowable(tips: readonly (readonly ProductTourTarget[])[]): number {
  const read = useCallback(
    () => tips.findIndex((targets) => targets.some((target) => target.anchor === null) || findTarget(targets) !== null),
    [tips]
  );
  return usePageValue(read, -1);
}

/** True once the component has been on screen for `ms`. */
export function useShownAfter(ms: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), ms);
    return () => window.clearTimeout(timer);
  }, [ms]);
  return shown;
}

/** True once `value` has stayed true for `ms`, so a moment of a page loading in does not count. */
export function useTrueFor(value: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    setHeld(false);
    if (!value) return;
    const timer = window.setTimeout(() => setHeld(true), ms);
    return () => window.clearTimeout(timer);
  }, [ms, value]);
  return value && held;
}

/** The corner card's resting distance from the bottom of the screen. */
const CARD_BOTTOM = 16;
/** The gap the card keeps above controls and toasts. */
const CARD_TOAST_GAP = 12;
const CARD_OBSTACLES = '[data-slot="toast-indicator"], [data-chat-composer]';

function onCardLayoutChange(listener: () => void): () => void {
  let observed: Element[] = [];
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => refresh());
  const refresh = () => {
    const next = Array.from(document.querySelectorAll(`${CARD_OBSTACLES}, [data-product-tour]`));
    if (next.length !== observed.length || next.some((element, index) => element !== observed[index])) {
      observer?.disconnect();
      for (const element of next) observer?.observe(element);
      observed = next;
    }
    listener();
  };
  refresh();
  // The page clock also discovers controls mounted after the card.
  const stopClock = onPageTick(refresh);
  window.addEventListener("resize", refresh);
  return () => {
    stopClock();
    observer?.disconnect();
    window.removeEventListener("resize", refresh);
  };
}

function bottomAboveChatAndToasts(): number {
  let top = Infinity;
  for (const element of document.querySelectorAll<HTMLElement>(CARD_OBSTACLES)) {
    const box = element.getBoundingClientRect();
    if (box.width > 0 && box.height > 0) top = Math.min(top, box.top);
  }
  return top === Infinity ? CARD_BOTTOM : Math.max(CARD_BOTTOM, window.innerHeight - top + CARD_TOAST_GAP);
}

/**
 * Keep the corner card above the composer, its queued messages, and any toast,
 * so a reward never covers Send or Stop. Pages without a composer keep the
 * usual corner position.
 */
const INITIAL_CARD_LAYOUT = { bottom: CARD_BOTTOM, fits: false };

export function useCornerCardLayout(card: HTMLElement | null): { bottom: number; fits: boolean } {
  const previous = useRef(INITIAL_CARD_LAYOUT);
  const read = useCallback(() => {
    const bottom = bottomAboveChatAndToasts();
    const fits = card !== null && card.offsetHeight + bottom + CARD_BOTTOM <= window.innerHeight;
    if (previous.current.bottom !== bottom || previous.current.fits !== fits) previous.current = { bottom, fits };
    return previous.current;
  }, [card]);
  return useSyncExternalStore(onCardLayoutChange, read, () => INITIAL_CARD_LAYOUT);
}

/**
 * What a tip points at, once it is on screen and has held still: a page that
 * is still loading swaps its drawing for the real content, and a tip pinned to
 * the drawing would jump. The page is read again as it changes, so a tip
 * follows it from an empty state to the first thing made there.
 */
export function useTourAnchor(targets: readonly ProductTourTarget[]): FoundTarget | null {
  const [anchor, setAnchor] = useState<FoundTarget | null>(null);

  useEffect(() => {
    let candidate: HTMLElement | null = null;
    let since = 0;
    let firstLook = true;
    const check = () => {
      const found = somethingElseIsOpen() ? null : findTarget(targets);
      if ((found?.element ?? null) !== candidate) {
        candidate = found?.element ?? null;
        // Already on screen when the tip opens: nothing is loading in, so no wait.
        since = firstLook ? -Infinity : Date.now();
      }
      firstLook = false;
      setAnchor((current) => {
        if (found === null) return null;
        // The same element can come to mean another target, like the trigger
        // area once a different trigger is chosen; it is on screen already, so
        // the new target shows at once.
        if (current !== null && found.element === current.element) return found.target === current.target ? current : found;
        if (Date.now() - since >= ANCHOR_SETTLE_MS) return found;
        return current !== null && visible(current.element) ? current : null;
      });
    };
    check();
    return onPageTick(check);
  }, [targets]);

  return anchor;
}

const NOTHING_CLOSED: ReadonlySet<string> = new Set();

/**
 * Ids closed on this visit to a page, which come back on the next visit. A
 * page is whatever `page` names; a new name starts with nothing closed.
 */
export function useClosedForVisit(page: string): {
  closed: ReadonlySet<string>;
  close: (id: string) => void;
  reopenAll: () => void;
} {
  const [state, setState] = useState<{ page: string; ids: ReadonlySet<string> }>({ page, ids: NOTHING_CLOSED });
  const close = useCallback((id: string) => {
    setState((current) => ({ page, ids: new Set([...(current.page === page ? current.ids : []), id]) }));
  }, [page]);
  const reopenAll = useCallback(() => setState({ page, ids: NOTHING_CLOSED }), [page]);
  // Leaving the page forgets what was closed on it.
  useEffect(() => {
    setState((current) => current.page === page ? current : { page, ids: NOTHING_CLOSED });
  }, [page]);
  return { closed: state.page === page ? state.ids : NOTHING_CLOSED, close, reopenAll };
}

/**
 * Whether someone is typing in this text box: it has focus and something in
 * it. Focus alone is not enough, since a new chat's box takes focus by itself.
 */
export function useTypingIn(element: HTMLElement | null): boolean {
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (!(element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement)) {
      setTyping(false);
      return;
    }
    const field = element;
    const update = () => setTyping(document.activeElement === field && field.value.trim().length > 0);
    update();
    for (const event of ["focus", "blur", "input"]) field.addEventListener(event, update);
    return () => {
      for (const event of ["focus", "blur", "input"]) field.removeEventListener(event, update);
    };
  }, [element]);
  return typing;
}

const TYPE_MS = 45;
const ERASE_MS = 18;
const HOLD_MS = 1_600;

/**
 * Types example tasks into a text box's placeholder, one after another, while
 * its tip is up, then puts the box's own placeholder back. The placeholder is
 * set on the element rather than through React: the composer owns that prop,
 * and only rewrites it when its own value changes. Reduced motion shows the
 * first example, still.
 */
export function useTypedPlaceholder(element: HTMLElement | null, examples: readonly string[] | undefined) {
  useEffect(() => {
    if (element === null || examples === undefined || examples.length === 0) return;
    if (!(element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement)) return;
    const field = element;
    const original = field.placeholder;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      field.placeholder = examples[0]!;
      return () => {
        field.placeholder = original;
      };
    }
    let example = 0;
    let length = 0;
    let erasing = false;
    let timer = 0;
    const step = () => {
      const text = examples[example]!;
      if (!erasing) {
        length += 1;
        field.placeholder = text.slice(0, length);
        if (length < text.length) timer = window.setTimeout(step, TYPE_MS);
        else {
          erasing = true;
          timer = window.setTimeout(step, HOLD_MS);
        }
        return;
      }
      length -= 1;
      field.placeholder = text.slice(0, length);
      if (length > 0) timer = window.setTimeout(step, ERASE_MS);
      else {
        erasing = false;
        example = (example + 1) % examples.length;
        timer = window.setTimeout(step, TYPE_MS * 4);
      }
    };
    field.placeholder = "";
    timer = window.setTimeout(step, TYPE_MS * 4);
    return () => {
      window.clearTimeout(timer);
      field.placeholder = original;
    };
  }, [element, examples]);
}
