"use client";

import { Children, createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Virtualizer, type CustomItemComponentProps, type VirtualizerHandle } from "virtua";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { ConversationScrollButton } from "@/components/ai-elements/conversation";
import { ROW_SPACING, useChatAppearance } from "./chat-appearance";
import { ChatSkeletonTurns } from "./chat-skeleton";
import { boundedTranscriptPosition, readTranscriptPosition, writeTranscriptPosition, type TranscriptAnchor } from "@/lib/transcript-position";
import { matchesTranscriptMessageKey } from "@/lib/historical-transcript";
import { cn } from "@/lib/utils";

interface TranscriptWindowHandle {
  /** Scrolls to a message's row; `lead` also shows that much above it, for a message drawn just above its row. */
  visit: (messageKey: string, lead?: number) => boolean;
  newest: () => boolean;
  activeTurn: (offset: number) => number;
  needsEarlierHistory: () => boolean;
  /** The saved reading line's message key while it is still being restored. */
  restoreTargetKey: () => string | undefined;
  cancelRestoration: () => void;
}

const WindowContext = createContext<RefObject<TranscriptWindowHandle | null> | null>(null);

export function TranscriptWindowProvider({ children }: { children: ReactNode }) {
  const controller = useRef<TranscriptWindowHandle | null>(null);
  return <WindowContext.Provider value={controller}>{children}</WindowContext.Provider>;
}

export const useTranscriptWindow = () => useContext(WindowContext);

export function WindowedScrollButton() {
  const controller = useTranscriptWindow();
  const { scrollToBottom } = useStickToBottomContext();
  return <ConversationScrollButton aria-label="Scroll to the newest message" onClick={() => {
    if (!controller?.current?.newest()) void scrollToBottom();
  }} />;
}

interface TranscriptRowsProps {
  enabled: boolean;
  sessionId?: string;
  messageKeys: readonly string[];
  /** React identity per row; a sent message keeps its row through receipt and storage. */
  rowKeys?: readonly string[];
  turnKeys: readonly string[];
  pinnedKeys: readonly string[];
  compactAfterKeys?: ReadonlySet<string>;
  running?: boolean;
  /** Eve is replaying the live tail after a reconnect; the answer so far is still arriving. */
  catchingUp?: boolean;
  historyFailed?: boolean;
  /** A history skeleton is already drawn, so the window's loader replaces it at once. */
  skeletonOnScreen?: boolean;
  children: ReactNode;
}

const sizeCaches = new Map<string, Map<string, number>>();
/** How long a newly arrived row eases in, matching `.transcript-row-enter`. */
const ENTER_MS = 260;
const CACHE_LIMIT = 10;

export function TranscriptRows(props: TranscriptRowsProps) {
  return props.sessionId === undefined ? <>{props.children}</> : <WindowedRows {...props} sessionId={props.sessionId} />;
}

function TranscriptWindowItem({ children, ref, style }: CustomItemComponentProps) {
  return <div ref={ref} style={style} className="hover:z-10 focus-within:z-20">{children}</div>;
}

function WindowedRows({ enabled, sessionId, messageKeys, rowKeys, turnKeys, pinnedKeys, compactAfterKeys, running, historyFailed, skeletonOnScreen = false, children }: TranscriptRowsProps & { sessionId: string }) {
  const controller = useTranscriptWindow();
  const spacing = ROW_SPACING[useChatAppearance()];
  const { scrollRef, stopScroll, scrollToBottom, state } = useStickToBottomContext();
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<VirtualizerHandle>(null);
  const requestedVisit = useRef<string | null>(null);
  const [savedPosition] = useState(() => running ? null : readTranscriptPosition(sessionId));
  const initialPosition = useRef(savedPosition);
  const restoreTarget = useRef(savedPosition !== null && !savedPosition.isAtBottom ? savedPosition.anchor ?? null : null);
  const [positionVisible, setPositionVisible] = useState(restoreTarget.current === null);
  // Rows start from estimated heights, so the first landing on the newest
  // message stays hidden until the rows in view are measured and at the bottom.
  const [landing, setLanding] = useState(restoreTarget.current === null);
  const [windowReady, setWindowReady] = useState(false);
  const initialized = useRef(false);
  const restoring = useRef(false);
  const anchor = useRef<TranscriptAnchor | null>(null);
  const capturedTop = useRef<number | null>(null);
  const wasAtBottom = useRef(true);
  const priorKeys = useRef(messageKeys);
  const entering = useRef(new Map<string, number>());
  const pendingAnchor = useRef<TranscriptAnchor | null>(null);
  const awaitingReaderScroll = useRef(false);
  const measuredMargin = useRef<number | null>(null);
  const latestKeys = useRef(messageKeys);
  const persist = useRef<() => void>(() => {});
  const [layout, setLayout] = useState<{ width: number; margin: number; cache: VirtualizerHandle["cache"] } | null>(null);
  const [inputKeys, setInputKeys] = useState<string[]>([]);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const prepended = priorKeys.current.length > 0
    && priorKeys.current[0] !== messageKeys[0]
    && messageKeys.indexOf(priorKeys.current[0]!) > 0;

  useLayoutEffect(() => {
    const element = host.current;
    const scroll = scrollRef.current ?? element?.closest("[data-transcript-content]")?.parentElement;
    if (!element || !scroll) return;
    const measure = () => {
      const width = scroll.clientWidth;
      const margin = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
      if (measuredMargin.current !== null && Math.abs(measuredMargin.current - margin) >= 1 && !wasAtBottom.current && !awaitingReaderScroll.current) {
        pendingAnchor.current ??= anchor.current;
      }
      measuredMargin.current = margin;
      setLayout(current => current?.width === width && Math.abs(current.margin - margin) < 1 ? current : {
        width, margin,
        cache: current?.cache ?? [messageKeys.map(key => sizeCaches.get(`${sessionId}:${width}`)?.get(key) ?? -1), 180]
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    observer.observe(element);
    return () => observer.disconnect();
  }, [scrollRef, sessionId]);

  const capture = useCallback(() => {
    const scroll = scrollRef.current;
    const handle = api.current;
    if (!scroll || !handle || !layout) return;
    const index = handle.findItemIndex(scroll.scrollTop);
    const messageKey = messageKeys[index];
    if (messageKey === undefined) return;
    const current = { messageKey, offset: scroll.scrollTop - layout.margin - handle.getItemOffset(index) };
    anchor.current = current;
    capturedTop.current = scroll.scrollTop;
    awaitingReaderScroll.current = false;
    // Row measurement can grow the viewport before the bottom lock catches up.
    // Preserve that intent instead of restoring an older anchor on the next page.
    wasAtBottom.current = restoreTarget.current === null
      && (state.isAtBottom || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 24);
    if (!restoring.current) writeTranscriptPosition(sessionId, scroll.scrollTop, wasAtBottom.current, current);
  }, [layout, messageKeys, scrollRef, sessionId, state]);

  useLayoutEffect(() => { persist.current = capture; latestKeys.current = messageKeys; }, [capture, messageKeys]);
  useLayoutEffect(() => () => {
    if (restoreTarget.current !== null) return;
    restoring.current = false;
    persist.current();
  }, []);

  const cancelRestoration = useCallback(() => {
    setPositionVisible(true);
    setLanding(false);
    initialPosition.current = null;
    restoreTarget.current = null;
    restoring.current = false;
  }, []);

  const yieldToReader = useCallback(() => {
    cancelRestoration();
    pendingAnchor.current = null;
    // Loading can commit before this input's native scroll event. Let that
    // event establish the next anchor before compensating layout changes.
    awaitingReaderScroll.current = true;
    // Composited scrolling may have moved before input and its scroll event.
    if (scrollRef.current?.scrollTop !== capturedTop.current) capture();
  }, [cancelRestoration, capture, scrollRef]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current ?? host.current?.closest("[data-transcript-content]")?.parentElement;
    if (!scroll) return;
    let touchY: number | null = null;
    const wheel = (event: WheelEvent) => { if (!event.ctrlKey && event.deltaY !== 0) yieldToReader(); };
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true]")) return;
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) yieldToReader();
    };
    const start = (event: TouchEvent) => { touchY = event.touches.length === 1 ? event.touches[0]!.clientY : null; };
    const move = (event: TouchEvent) => {
      const next = event.touches.length === 1 ? event.touches[0]!.clientY : null;
      if (touchY !== null && next !== null && next !== touchY) {
        yieldToReader();
        if (enabled && next > touchY) stopScroll();
      }
      touchY = next;
    };
    const end = () => { touchY = null; };
    scroll.addEventListener("wheel", wheel, { passive: true });
    scroll.addEventListener("keydown", key);
    scroll.addEventListener("touchstart", start, { passive: true });
    scroll.addEventListener("touchmove", move, { passive: true });
    scroll.addEventListener("touchend", end, { passive: true });
    scroll.addEventListener("touchcancel", end, { passive: true });
    return () => {
      scroll.removeEventListener("wheel", wheel);
      scroll.removeEventListener("keydown", key);
      scroll.removeEventListener("touchstart", start);
      scroll.removeEventListener("touchmove", move);
      scroll.removeEventListener("touchend", end);
      scroll.removeEventListener("touchcancel", end);
    };
  }, [enabled, scrollRef, stopScroll, yieldToReader]);

  useLayoutEffect(() => {
    const migrate = (anchor: TranscriptAnchor | null): TranscriptAnchor | null => {
      if (anchor === null || messageKeys.includes(anchor.messageKey)) return anchor;
      const key = messageKeys.find(key => matchesTranscriptMessageKey(key, anchor.messageKey));
      return key === undefined ? anchor : { ...anchor, messageKey: key };
    };
    restoreTarget.current = migrate(restoreTarget.current);
    pendingAnchor.current = migrate(pendingAnchor.current);
    const saved = initialPosition.current;
    if (saved?.anchor !== undefined) initialPosition.current = { ...saved, anchor: migrate(saved.anchor)! };
  }, [messageKeys]);

  useLayoutEffect(() => {
    const handle = api.current;
    const scroll = scrollRef.current;
    if (!layout || !handle || !scroll || messageKeys.length === 0 || initialized.current) return;
    initialized.current = true;
    const requestedIndex = requestedVisit.current === null ? -1 : messageKeys.indexOf(requestedVisit.current);
    requestedVisit.current = null;
    if (requestedIndex >= 0) {
      setLanding(false);
      stopScroll();
      handle.scrollToIndex(requestedIndex, { align: "start", offset: -24 });
      return;
    }
    const saved = running ? null : initialPosition.current;
    if (saved !== null && !saved.isAtBottom) {
      setLanding(false);
      stopScroll();
      restoring.current = true;
      const index = saved.anchor === undefined ? -1 : messageKeys.indexOf(saved.anchor.messageKey);
      if (index >= 0) {
        handle.scrollToIndex(index, { align: "start", offset: saved.anchor!.offset });
      }
      else handle.scrollTo(saved.position);
    } else {
      // Land on the newest message before the first paint, not a frame after it.
      state.scrollTop = Math.max(scroll.scrollHeight - scroll.clientHeight, 0);
      void scrollToBottom({ animation: "instant" });
    }
  }, [layout, messageKeys, running, scrollRef, scrollToBottom, sessionId, state, stopScroll]);

  useLayoutEffect(() => {
    const old = priorKeys.current;
    priorKeys.current = messageKeys;
    if (old.length > 0 && old.join("\0") !== messageKeys.join("\0") && !wasAtBottom.current && !awaitingReaderScroll.current) {
      pendingAnchor.current = anchor.current;
    }
    const element = host.current;
    const scroll = scrollRef.current;
    if (!layout || !element || !scroll) return;
    const margin = element.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (Math.abs(layout.margin - margin) >= 1) {
      if (!wasAtBottom.current && !awaitingReaderScroll.current) pendingAnchor.current ??= anchor.current;
      measuredMargin.current = margin;
      setLayout(current => current === null ? current : { ...current, margin });
      return;
    }
    const savedAnchor = restoreTarget.current;
    const restoredIndex = savedAnchor === null ? -1 : messageKeys.indexOf(savedAnchor.messageKey);
    if (savedAnchor !== null && restoredIndex >= 0) {
      pendingAnchor.current = null;
      restoring.current = true;
      stopScroll();
      api.current?.scrollToIndex(restoredIndex, { align: "start", offset: savedAnchor.offset });
      return;
    }
    const target = pendingAnchor.current;
    if (target === null) return;
    pendingAnchor.current = null;
    const index = messageKeys.indexOf(target.messageKey);
    if (index >= 0) {
      stopScroll();
      api.current?.scrollToIndex(index, { align: "start", offset: target.offset });
    }
  });

  useLayoutEffect(() => {
    if (controller === null) return;
    const indexes = new Map(messageKeys.map((key, index) => [key, index]));
    const turns = turnKeys.map(key => indexes.get(key) ?? -1);
    const handle: TranscriptWindowHandle = {
      visit(key, lead = 0) {
        const index = indexes.get(key);
        if (index === undefined) return false;
        cancelRestoration();
        awaitingReaderScroll.current = false;
        pendingAnchor.current = null;
        stopScroll();
        if (api.current === null) requestedVisit.current = key;
        else {
          const scroll = scrollRef.current;
          const top = (layout?.margin ?? 0) + api.current.getItemOffset(index) - 24 - lead;
          const distance = scroll === null ? Infinity : Math.abs(top - scroll.scrollTop);
          awaitingReaderScroll.current = distance > 1;
          api.current.scrollToIndex(index, { align: "start", offset: -24 - lead });
        }
        return true;
      },
      newest() {
        cancelRestoration();
        awaitingReaderScroll.current = false;
        pendingAnchor.current = null;
        if (!enabled || api.current === null) return false;
        api.current.scrollToIndex(messageKeys.length - 1, { align: "end" });
        void scrollToBottom({ animation: "instant" });
        return true;
      },
      activeTurn(offset) {
        const index = api.current?.findItemIndex(offset) ?? 0;
        let low = 0, high = turns.length - 1, active = 0;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          if (turns[middle]! <= index) { active = middle; low = middle + 1; }
          else high = middle - 1;
        }
        return active;
      },
      needsEarlierHistory: () => restoreTarget.current !== null && initialized.current && !indexes.has(restoreTarget.current.messageKey),
      restoreTargetKey: () => restoreTarget.current?.messageKey,
      cancelRestoration
    };
    controller.current = handle;
    return () => { if (controller.current === handle) controller.current = null; };
  }, [cancelRestoration, controller, enabled, layout, messageKeys, scrollRef, scrollToBottom, stopScroll, turnKeys]);

  const hasMessages = messageKeys.length > 0;
  /** Whether any loaded row is on screen and shown. */
  const rowsVisible = useCallback(() => {
    const viewport = scrollRef.current?.getBoundingClientRect();
    const rows = host.current?.querySelectorAll<HTMLElement>("[data-transcript-window-row]");
    return viewport !== undefined && Array.from(rows ?? []).some(row => {
      const box = row.getBoundingClientRect();
      return box.height > 0 && box.bottom > viewport.top && box.top < viewport.bottom
        && getComputedStyle(row).visibility === "visible";
    });
  }, [scrollRef]);
  // A new chat's first exchange shows as soon as it renders: its user row
  // starts at the top, and a reply below it streams in at the bottom anyway.
  const firstExchange = messageKeys.length <= (running ? 2 : 1);
  // Catch-up updates existing rows in place. It must not keep readable saved
  // messages hidden while the live stream reconnects.
  useLayoutEffect(() => {
    if (!landing || !hasMessages || !layout) return;
    // A failed history read shows its retry instead of the loader, so the
    // messages it has, such as Eve's replay, show at once rather than stay hidden.
    if (firstExchange || historyFailed) { setLanding(false); return; }
    const newest = latestKeys.current.at(-1);
    const settled = () => {
      const scroll = scrollRef.current;
      const handle = api.current;
      if (!scroll || !handle || !initialized.current) return false;
      if (scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 1) return false;
      const viewport = scroll.getBoundingClientRect();
      return Array.from(host.current?.querySelectorAll<HTMLElement>("[data-transcript-window-row]") ?? []).every(row => {
        const box = row.getBoundingClientRect();
        if (box.bottom <= viewport.top || box.top >= viewport.bottom) return true;
        const key = row.dataset.transcriptWindowRow!;
        // Wait for an image with no remembered box, or it grows the chat after it shows.
        if (Array.from(row.querySelectorAll("img")).some(image => !image.complete && image.style.aspectRatio === "")) return false;
        // A streaming answer resizes every frame, and the bottom lock already follows it.
        if (running && key === newest) return true;
        const index = latestKeys.current.indexOf(key);
        return index < 0 || Math.abs(handle.getItemSize(index) - box.height) <= 1;
      });
    };
    // Remembered heights usually place the rows correctly before the first paint.
    if (settled()) { setLanding(false); return; }
    let frame: number;
    let settledFrames = 0;
    const started = performance.now();
    const check = () => {
      settledFrames = settled() ? settledFrames + 1 : 0;
      // A slow image, a row that keeps resizing or a slow replay must not hide the chat for long.
      if (settledFrames >= 2 || performance.now() - started > 1000) { setLanding(false); return; }
      const scroll = scrollRef.current;
      if (scroll) scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
      frame = requestAnimationFrame(check);
    };
    frame = requestAnimationFrame(check);
    return () => cancelAnimationFrame(frame);
  }, [firstExchange, hasMessages, historyFailed, landing, layout, running, scrollRef]);

  useLayoutEffect(() => {
    if (windowReady || !hasMessages || !layout || historyFailed) return;
    let frame = 0;
    const reveal = () => {
      if (rowsVisible()) setWindowReady(true);
      else frame = requestAnimationFrame(reveal);
    };
    // Rows already on screen at this commit are ready before the first paint, so no loader is drawn over them.
    if (rowsVisible()) setWindowReady(true);
    else frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [hasMessages, historyFailed, layout, rowsVisible, windowReady]);

  useEffect(() => {
    if (positionVisible || !hasMessages || historyFailed) return;
    // Position restoration is optional. Keep loaded history usable if the
    // saved place cannot be established, rather than leaving it hidden.
    const timeout = setTimeout(cancelRestoration, 10_000);
    return () => clearTimeout(timeout);
  }, [cancelRestoration, hasMessages, historyFailed, positionVisible]);

  useLayoutEffect(() => {
    const target = restoreTarget.current;
    const scroll = scrollRef.current;
    const handle = api.current;
    if (positionVisible || target === null || !layout || !scroll || !handle) return;
    const index = messageKeys.indexOf(target.messageKey);
    if (index < 0) return;
    let frame: number;
    let settledFrames = 0;
    const reveal = () => {
      if (restoreTarget.current !== target) return;
      const rows = Array.from(host.current?.querySelectorAll<HTMLElement>("[data-transcript-window-row]") ?? []);
      const row = rows.find(element => element.dataset.transcriptWindowRow === target.messageKey);
      const top = layout.margin + handle.getItemOffset(index);
      const expected = boundedTranscriptPosition(top + target.offset, scroll.scrollHeight, scroll.clientHeight);
      const bounds = row?.getBoundingClientRect();
      const viewport = scroll.getBoundingClientRect();
      // Offscreen cards and media can keep resizing after this line is ready.
      const measured = bounds && Math.abs(handle.getItemSize(index) - bounds.height) <= 1;
      const positioned = bounds && bounds.height > 0 && Math.abs(scroll.scrollTop - expected) <= 2
        && Math.abs(bounds.top - viewport.top - top + scroll.scrollTop) <= 2;
      settledFrames = measured && positioned ? settledFrames + 1 : 0;
      if (settledFrames >= 2) {
        restoreTarget.current = null;
        restoring.current = false;
        setPositionVisible(true);
        capture();
        return;
      }
      if (Math.abs(scroll.scrollTop - expected) > 1) handle.scrollTo(expected);
      frame = requestAnimationFrame(reveal);
    };
    frame = requestAnimationFrame(reveal);
    return () => cancelAnimationFrame(frame);
  }, [capture, layout, messageKeys, positionVisible, scrollRef]);

  useLayoutEffect(() => {
    const selectionChanged = () => {
      const messageKeys = latestKeys.current;
      const selection = window.getSelection();
      const rowKey = (node: Node | null) => (node instanceof Element ? node : node?.parentElement)
        ?.closest<HTMLElement>("[data-transcript-window-row]")?.dataset.transcriptWindowRow;
      const first = rowKey(selection?.anchorNode ?? null);
      const last = rowKey(selection?.focusNode ?? null);
      const start = first === undefined ? -1 : messageKeys.indexOf(first);
      const end = last === undefined ? -1 : messageKeys.indexOf(last);
      const next = selection?.isCollapsed === false && start >= 0 && end >= 0
        ? messageKeys.slice(Math.min(start, end), Math.max(start, end) + 1) : [];
      setSelectedKeys(current => current.join("\0") === next.join("\0") ? current : [...next]);
    };
    document.addEventListener("selectionchange", selectionChanged);
    return () => document.removeEventListener("selectionchange", selectionChanged);
  }, []);

  const rememberSizes = () => {
    const scroll = scrollRef.current;
    if (!scroll || !host.current) return;
    const key = `${sessionId}:${scroll.clientWidth}`;
    const sizes = sizeCaches.get(key) ?? new Map<string, number>();
    for (const row of host.current.querySelectorAll<HTMLElement>("[data-transcript-window-row]")) {
      sizes.set(row.dataset.transcriptWindowRow!, row.getBoundingClientRect().height);
    }
    if (state.isAtBottom) void scrollToBottom({ animation: "instant", preserveScrollPosition: true });
    // Rows are measured as they first lay out, so the loader leaves then rather than a frame later.
    if (!windowReady && rowsVisible()) setWindowReady(true);
    sizeCaches.delete(key);
    sizeCaches.set(key, sizes);
    while (sizeCaches.size > CACHE_LIMIT) sizeCaches.delete(sizeCaches.keys().next().value!);
  };

  // Rows that arrive while the reader is here ease in. Opening, restoring and
  // earlier pages do not, and a confirmed row replacing its temporary copy is
  // the same message, so only rows beyond those replacements count as new.
  const now = performance.now();
  for (const [key, at] of entering.current) if (now - at > ENTER_MS * 2) entering.current.delete(key);
  if (windowReady && positionVisible && !landing && !prepended && priorKeys.current !== messageKeys) {
    const prior = new Set(priorKeys.current);
    const current = new Set(messageKeys);
    const replaced = priorKeys.current.filter(key => !current.has(key)).length;
    for (const key of messageKeys.filter(key => !prior.has(key)).slice(replaced)) {
      if (!entering.current.has(key)) entering.current.set(key, now);
    }
  }
  const kept = new Set([...pinnedKeys, ...selectedKeys, ...inputKeys, focusedKey]);
  const keepMounted = messageKeys.flatMap((key, index) => !enabled || kept.has(key) ? [index] : []);
  return <div ref={host} data-transcript-window="">
    {hasMessages && (!windowReady || !positionVisible || landing) && <div className={cn("chat-window-loading pointer-events-none sticky top-0 z-10 h-0", skeletonOnScreen && "chat-window-loading-now")}>
      {!positionVisible && <p className="sr-only" role="status">Returning to your place...</p>}
      {/* A failed history read shows its own retry instead of a loader. */}
      {!historyFailed && <ChatSkeletonTurns className={cn(!skeletonOnScreen && "chat-skeleton-fade-in chat-skeleton-late", "flex flex-col gap-6")} />}
    </div>}
    {layout !== null && <Virtualizer ref={api} scrollRef={scrollRef} item={TranscriptWindowItem} itemSize={180} bufferSize={800}
      startMargin={layout.margin} cache={layout.cache} shift={prepended} keepMounted={keepMounted}
      onResize={rememberSizes} onScroll={capture} onScrollEnd={() => {
        if (restoreTarget.current === null) restoring.current = false;
        capture();
      }}>
      {Children.toArray(children).map((child, index) => <div key={rowKeys?.[index] ?? messageKeys[index]}
        data-transcript-window-row={messageKeys[index]}
        style={positionVisible && !landing ? undefined : { visibility: "hidden" }}
        className={`flex min-w-0 flex-col ${spacing.gap} empty:hidden ${index === messageKeys.length - 1 ? "pb-0" : compactAfterKeys?.has(messageKeys[index]!) ? "pb-2" : spacing.pad}${now - (entering.current.get(messageKeys[index]!) ?? -Infinity) < ENTER_MS * 2 ? " transcript-row-enter" : ""}`}
        onFocusCapture={event => {
          const key = messageKeys[index];
          setFocusedKey(key ?? null);
          if (key !== undefined && event.currentTarget.querySelector("form, input, textarea, select, [contenteditable=true]")) {
            setInputKeys(current => current.includes(key) ? current : [...current, key]);
          }
        }}
        onBlurCapture={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedKey(null);
        }}>
        {child}
      </div>)}
    </Virtualizer>}
  </div>;
}
