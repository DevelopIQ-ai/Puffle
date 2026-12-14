"use client";

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { ApiError, getComputer, getComputerTabs, wakeComputer, type Computer } from "@/lib/console-api";
import type { SavedBrowserLoginView } from "@/lib/console-api";
import { BrowserScreen } from "./browser-screen";
import { ComputerScreen } from "./computer-screen";
import { PuffleLoading } from "@/components/puffle-loading";
import { Hint } from "@/components/ui/hint";
import { GlobeIcon, MonitorIcon, PointerIcon } from "@/components/ui/icons";

/**
 * The current Eve session's durable computer, live, next to the chat.
 *
 * This is that session machine's own screen over noVNC, so watching is watching
 * the same desktop the agent clicks on, and the screen takes mouse, keyboard
 * and the clipboard too.
 *
 * A Browser click directly requests the session's live browser. The server
 * reuses one already running or starts one, independently of the VM. Automatic
 * screen reads stay passive; an idle desktop pane still wakes it as before.
 *
 * A turn using the desktop wakes it without being asked, so an already-open
 * pane reads the state again when a new driving turn starts and keeps looking
 * while the machine starts. It does not refresh for every tool call because a
 * fresh signed URL would reconnect noVNC and interrupt the live viewer.
 *
 * Browser and Computer tabs switch the screen without closing the pane.
 */
export interface ComputerPaneProps {
  /** The exact Eve session whose durable computer this pane may show. */
  sessionId: string;
  /** Another member's chat must never expose or wake its interactive computer. */
  readOnly?: boolean;
  /** Keeps the pane mounted while its exit animation finishes. */
  closing?: boolean;
  animate?: boolean;
  initialWidth?: number|null;
  onWidthChange?: (width:number|null)=>void;
  /** Whether a running turn is driving the desktop, and so may still be waking it. */
  watching: boolean;
  /** The current turn's latest screen-driving tool; null for a manually opened pane. */
  activeTool?: "browser" | "computer" | null;
  /** The latest Browser call successfully closed the browser. */
  browserClosed?: boolean;
  /** Restores a screen choice without requesting a new browser or VM. */
  initialScreen?: "browser" | "vm" | null;
  /** The screen the person asked for from the chat header, if any. */
  requestedScreen?: "browser" | "vm" | null;
  /** Bumped on every header request, so asking for the same screen again still lands. */
  screenRequest?: number;
  /** Told which screen the pane is showing, whoever chose it, and null once it is gone. */
  onScreenShown?: (screen: "browser" | "vm" | null) => void;
  /** Closes the pane, which the resizer does when dragged past its own edge. */
  onClose: () => void;
  /** Re-reads wallet state after a billed wake reserves compute credit. */
  onBillingRefresh?: () => void;
  /** Re-read the screen after the chat sign-in card changes browser state. */
  refreshKey?: number;
  onBusyChange?: (busy: boolean) => void;
  /** The chat owns browser status and recovery notices. */
  noticeTarget?: HTMLElement | null;
  /** Opens saved-access management only when the owner asks for it. */
}

/** How long a just-vanished live browser keeps being asked about the recording its stop may still be writing. */
const RECORDING_GRACE_MS = 60_000;
/** How often to re-read a computer that is not showing a screen yet. */
const POLL_MS = 4_000;
/** How often to re-read a computer whose screen is already up. */
const WATCH_POLL_MS = 20_000;
/** How long before a signed viewer url runs out to take a fresh one. */
const URL_RENEW_MS = 5 * 60_000;
/** How long to leave a machine that answered a wake badly before asking again. */
const RECOVERY_RETRY_MS = 5_000;
/** How long one read may hold the watching clock back before the next goes anyway. */
const READ_STALL_MS = 5 * WATCH_POLL_MS;
/** How long after the viewer's connection drops to read the machine's state. */
const DROP_READ_MS = 3_000;
/** How many times to bring a lost screen back before saying it did not come. */
const RECOVERY_TRIES = 4;
/** The first wait before asking again for a browser that is still on its way, doubled up to the cap. */
const BROWSER_RETRY_MS = 2_000;
const BROWSER_RETRY_MAX_MS = 30_000;
const BROWSER_RECOVERY_ATTEMPTS = 3;
/* A recovery that has to start a new browser waits on the server's claim wait
   and the profile save behind it before the provider create, so a shorter
   wait gives up on a start that is still running and asks again into it. */
const BROWSER_RECOVERY_WAIT_MS = 180_000;
/* A page must stay usable this long before automatic recovery gets its full
   budget back. A busy page that fails the pane's check again right after each
   healthy verdict would otherwise loop through checks and remounts forever. */
const BROWSER_RECOVERY_STABLE_MS = 60_000;
/** How long a screen press that follows another closely waits for a further press. */
const ARRANGE_SETTLE_MS = 300;
/* Poll reads count as driving for this long after the last keystroke or
   pointer event the screen forwarded: long enough that typing keeps the
   browser's idle clock refreshed, short enough that a pane left on a browser
   nobody is using cannot hold it past the idle sweep. */
const BROWSER_DRIVE_MS = 60_000;
const MIN_WIDTH = 280;
const CLOSE_DRAG_WIDTH = 216;
const WIDTH_STEP = 24;

export function ComputerPane({ sessionId, readOnly=false, closing=false, animate=true, initialWidth=null, onWidthChange, watching, activeTool=null, browserClosed=false, initialScreen=null, requestedScreen=null, screenRequest=0, onScreenShown, onClose, onBillingRefresh, refreshKey=0, onBusyChange, noticeTarget }: ComputerPaneProps) {
  const viewId = useId();
  const [login, setLogin] = useState<SavedBrowserLoginView | null>(null);
  const restoreFailed = login?.restoreFailed === true;
  const restoreExpired = login?.restoreExpired === true;
  const restoring = login?.restoring === true || restoreFailed || restoreExpired;
  const [computer, setComputer] = useState<Computer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const accessRestricted = readOnly || computerAccessDenied(error);
  const privateBrowserHeld = login !== null && ["private", "verifying", "checking", "account_required", "cancelled"].includes(login.phase);
  const browserRecoveryAllowed = !accessRestricted && !privateBrowserHeld && !login?.cancellationPending;
  const [wakeAttempt, setWakeAttempt] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [lastRefresh, setLastRefresh] = useState(refreshKey);
  if (lastRefresh !== refreshKey) { setLastRefresh(refreshKey); setAttempt(value => value + 1); }
  useEffect(() => { onBusyChange?.(busy || (restoring && !restoreFailed)); }, [busy, restoring, restoreFailed, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const [retry, setRetry] = useState(0);
  /* How many times in a row the browser has not opened yet. The pane keeps
     asking while the person looks at it, so a browser on its way never turns
     into a failure screen. */
  const [browserRetry, setBrowserRetry] = useState(0);
  const [recovering, setRecovering] = useState(false);
  const [mountGeneration, setMountGeneration] = useState(0);
  /* Which screen the pane shows when the session has two: the remote browser's
     live page, or the machine's own desktop. The browser leads because it is
     what a cloud-backed turn actually drives. */
  const [screen, setScreen] = useState<"default" | "browser" | "vm">(activeTool === "computer" ? "vm" : activeTool ?? requestedScreen ?? initialScreen ?? "default");
  const [lastTool, setLastTool] = useState(activeTool);
  const [lastRequest, setLastRequest] = useState(screenRequest);
  // A successful manual start supersedes the transcript's last close result.
  // A later Browser call clears that override before its own close can land.
  const [manualBrowserOpen, setManualBrowserOpen] = useState(false);
  const [lastBrowserClosed, setLastBrowserClosed] = useState(browserClosed);
  if (browserClosed !== lastBrowserClosed) {
    setLastBrowserClosed(browserClosed);
    setManualBrowserOpen(false);
  }
  /* Opening the browser shows its screen under a "Take control" veil first, so
     a person arriving to watch does not click into the page by accident. The
     first click lifts it, and from then on every input is the machine's own. */
  const [controlOffered, setControlOffered] = useState(activeTool === "browser" || (activeTool === null && (requestedScreen ?? initialScreen) === "browser"));
  /* Whether the person actually took control (the veil can also never come up
     at all, which must not focus the remote screen on its own). */
  const [controlled, setControlled] = useState(false);
  const browserBackgroundChanged = useCallback((background: boolean) => {
    if (background) { setControlled(false); setControlOffered(true); }
  }, []);
  useEffect(() => {
    if (!readOnly && login?.phase === "private") { setControlOffered(false); setControlled(true); }
  }, [login?.phase, readOnly]);
  /* The reads run inside effects that do not re-arm when control is taken,
     so they ask the ref whether the person holds control. */
  const controlledRef = useRef(false);
  controlledRef.current = controlled;

  /* The person's latest header request, as the machine should arrange it: the
     browser button puts chrome in front, since a desktop up a while can have it
     closed or buried, and the computer button clears chrome off the desktop,
     since chrome opens maximized over it. The count lets a repeat land, and
     `gap` is how soon it followed the press before it. */
  const [arrange, setArrange] = useState<{ screen: "browser" | "desktop" | null; attempt: number; at: number; gap: number }>(
    activeTool !== null || requestedScreen === null
      ? { screen: null, attempt: 0, at: -Infinity, gap: Infinity }
      : { screen: requestedScreen === "browser" ? "browser" : "desktop", attempt: 1, at: -Infinity, gap: Infinity }
  );
  const arranged = useRef(0);
  /* The pane lost its line or its page stopped answering. The next browser
     open asks the server to check that the browser answers and identify the resource to restart if needed.
     The ref lives until an open succeeds, so a quiet retry of a failed open still asks. */
  const lostLine = useRef(false);
  const [retryingLost, setRetryingLost] = useState(false);
  const [browserRecovery, setBrowserRecovery] = useState<NonNullable<NonNullable<Computer["browser"]>["recovery"]> | undefined>();
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const recoveryPaused = useRef(false);
  const recoveryAttempts = useRef(0);
  /* When the viewer last became usable after a recovery. Null while a recovery runs. */
  const recoveryReadyAt = useRef<number | null>(null);
  /* Automatic recovery stopped at its budget. A page that becomes usable afterwards clears that notice. */
  const recoveryCapped = useRef(false);
  /* The owner pressed Recover page. During a private sign-in the pane never starts recovery
     itself, but it finishes the one the owner asked for, including its restart. */
  const ownerRecovery = useRef(false);
  const recoveryContinues = browserRecoveryAllowed || (ownerRecovery.current && !accessRestricted && !login?.cancellationPending);
  const recoveryRequest = useRef<{ controller: AbortController; restart?: "check" | "page" | "browser" } | null>(null);
  const restoreInputControl = useRef(false);
  const lastBrowserFrame = useRef<{ controlUrl: string; data: string } | null>(null);
  useEffect(() => () => recoveryRequest.current?.controller.abort(), []);
  const browserOpening = useRef<{ sessionId: string; wakeAttempt: number;
    repair: typeof recoveryRequest.current; recoverLostBrowser: boolean;
    promise: ReturnType<typeof wakeComputer> } | null>(null);
  /* The last wake the pane asked for. A Reconnect or a recovery asks once, so
     a later header press on the machine it brought back is an arrangement,
     not another wake. */
  const wakesSent = useRef(0);
  // Keep the chosen screen when a turn settles or a URL arrives. A change of
  // driving tool selects its own screen before children can mount the wrong one.
  if (activeTool !== lastTool) {
    setLastTool(activeTool);
    if (activeTool !== null) setScreen(activeTool === "computer" ? "vm" : "browser");
    if (activeTool === "browser") setControlOffered(login?.phase !== "private");
  }
  if (screenRequest !== lastRequest) {
    setLastRequest(screenRequest);
    if (requestedScreen !== null) selectScreen(requestedScreen);
  }
  function selectScreen(next: "browser" | "vm") {
    if (accessRestricted) return;
    setScreen(next);
    setControlOffered(next === "browser" && login?.phase !== "private");
    const at = performance.now();
    setArrange((current) => ({
      screen: next === "browser" ? "browser" : "desktop",
      attempt: current.attempt + 1,
      at,
      gap: at - current.at
    }));
  }
  /* The last render that still had a live remote browser. 0 means none yet. */
  const browserLiveAt = useRef(0);
  const closedBrowser = browserClosed && !manualBrowserOpen && computer?.browser !== undefined;
  if (closedBrowser && computer?.browser?.url != null) {
    /* A close discards the live page only: a replay already delivered with no
       live URL needs nothing thrown away, and writing a new browser object
       here would loop the render forever. */
    const recording = computer.browser.recording;
    setComputer({ ...computer, browser: recording !== undefined ? { url: null, expiresAt: null, recording } : null });
  }
  const browserUrl = closedBrowser ? null : computer?.browser?.url ?? null;
  /* The pane's own control channel to the live browser. When it is present the
     pane draws and drives the screen itself rather than trusting the
     provider's hosted page, whose key handling loses keystrokes. */
  const browserControlUrl = closedBrowser ? null : computer?.browser?.controlUrl ?? null;
  const browserAvailable = browserUrl !== null || browserControlUrl !== null;
  const previousBrowserGeneration = useRef<number | undefined>(undefined);
  const currentBrowserGeneration = computer?.browser?.generation;
  if (currentBrowserGeneration !== undefined && currentBrowserGeneration !== previousBrowserGeneration.current) {
    if (previousBrowserGeneration.current !== undefined && (browserRecovery?.state !== "restarted" || browserRecovery.scope !== "browser")) {
      setBrowserRecovery({ state: "restarted", scope: "browser" });
    }
    previousBrowserGeneration.current = currentBrowserGeneration;
  }
  const previousBrowserControlUrl = useRef<string | null>(null);
  if (browserControlUrl !== null && browserControlUrl !== previousBrowserControlUrl.current) {
    if (previousBrowserControlUrl.current !== null && browserRecoveryAllowed) {
      setRetryingLost(true);
      setControlled(false);
      setControlOffered(true);
    }
    previousBrowserControlUrl.current = browserControlUrl;
  }
  /* The browser is shared by all of this person's chats. The pane asks the server which pages are this chat's and shows only those. */
  const browserTabScope = useCallback((targetIds: readonly string[], signal?: AbortSignal, popupCandidates?: readonly string[]) =>
    getComputerTabs(sessionId, targetIds, signal, popupCandidates), [sessionId]);
  /* Poll reads count as engaged only while somebody is actually driving: on
     the pane's own channel that means input is flowing, so a controlled
     browser nobody touches stops refreshing its idle clock. The iframe
     fallback cannot see the person's input at all, so while it is the screen
     in front of someone holding control its reads count as engaged until
     they switch away. */
  const lastBrowserInputAt = useRef(0);
  const browserControlUrlRef = useRef(browserControlUrl);
  browserControlUrlRef.current = browserControlUrl;
  const screenRef = useRef(screen);
  screenRef.current = screen;
  const driving = () =>
    controlledRef.current &&
    (browserControlUrlRef.current !== null
      ? Date.now() - lastBrowserInputAt.current < BROWSER_DRIVE_MS
      : screenRef.current === "browser");
  const browserRecording = computer?.browser?.recording ?? null;
  /* The provider re-signs the replay URL on every read, and the video element
     is keyed by its src: keeping the first URL it was handed is the difference
     between a replay and a video that restarts on every view push. The pin is
     per generation, so a next browser's replay can never wear the last one's
     URL, and clears whenever no replay is up. A pinned URL outliving its
     signature is dropped by the video's own error event. */
  const pinnedRecording = useRef<{ generation: number; url: string } | null>(null);
  const failedRecordingUrl = useRef<string | null>(null);
  const recordingRereads = useRef<{ generation: number; count: number }>({ generation: -1, count: 0 });
  if (browserRecording === null) {
    pinnedRecording.current = null;
    failedRecordingUrl.current = null;
  } else if (
    (pinnedRecording.current === null || pinnedRecording.current.generation !== browserRecording.generation)
    && browserRecording.url !== failedRecordingUrl.current
  ) {
    /* A URL that already errored is never re-pinned: it would fail and remount
       on a loop until the next read lands a re-signed one. */
    pinnedRecording.current = { generation: browserRecording.generation, url: browserRecording.url };
  }
  const recordingUrl = browserRecording === null ? null : pinnedRecording.current?.url ?? null;
  /* A video still being processed is coming, not gone: the pane stays on the
     browser screen and keeps asking until the replay or a settled answer.
     The stop that took the live page races the recording row it leaves, so a
     browser seen inside the grace window counts as still finishing: a read in
     that gap sees nothing and must not be the ended state. */
  /* Only a live page counts: a pending read landing the same second the
     recording settles unavailable would otherwise hold the finishing card
     open for the whole window past a settled answer. */
  if (browserAvailable) browserLiveAt.current = Date.now();
  const finishingRecording = computer?.browser?.recoverable !== true && browserRecording === null && !browserAvailable
    && (computer?.browser?.recordingPending === true
        || (browserLiveAt.current !== 0 && Date.now() - browserLiveAt.current < RECORDING_GRACE_MS));
  const pendingBrowser = !closedBrowser && !browserAvailable && computer?.browser?.url === null && browserRecording === null && !finishingRecording;
  const waitingBrowser = !closedBrowser && (screen === "browser" || (screen === "default" && pendingBrowser)) && !browserAvailable
    && (computer === null || computer.browser === null || pendingBrowser) && computer?.state !== "disabled";
  const preparingBrowser = waitingBrowser && error === null && (watching || busy || recovering || pendingBrowser);
  const onBrowser = screen !== "vm" && (browserAvailable || browserRecording !== null || finishingRecording || waitingBrowser || closedBrowser);
  /* The screen the header's buttons answer to. A turn can open the pane on
     the browser without either button being pressed, and the header only
     knows that from here. */
  const shownScreen = screen === "default" ? (onBrowser ? "browser" : "vm") : screen;
  useEffect(() => {
    onScreenShown?.(accessRestricted ? null : shownScreen);
  }, [accessRestricted, onScreenShown, shownScreen]);
  useEffect(() => () => onScreenShown?.(null), [onScreenShown]);
  const boundedWidth = useCallback((next: number): number => {
    const maximum = Math.max(MIN_WIDTH, Math.min(window.innerWidth * 0.72, window.innerWidth - 360));
    return Math.round(Math.min(maximum, Math.max(MIN_WIDTH, next)));
  }, []);
  const [width, setWidthState] = useState<number | null>(() => initialWidth === null ? null : boundedWidth(initialWidth));
  const setWidth=useCallback((next:number)=>{setWidthState(next);onWidthChange?.(next);},[onWidthChange]);
  /* A saved width can be bounded down on a smaller window; the workspace's top bar draws the pane's edge from the reported width. */
  useEffect(() => {
    if (width !== initialWidth) onWidthChange?.(width);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const closeOnRelease = useRef(false);
  const dragWidth = useRef<number | null>(null);
  /* The width before a drag began. A drag past the edge closes the pane, and the
     sliver it was dragged down to must not be the width it reopens at. */
  const widthBeforeDrag = useRef<number | null>(null);
  /* Which read is the current one. A wake bumps it synchronously, so a passive
     read still in flight cannot answer over the machine the wake just returned. */
  const read = useRef(0);
  const shownComputer = useRef(computer);
  shownComputer.current = computer;
  const refreshedAttempt = useRef(attempt);
  const wasWatching = useRef(watching);
  const watchingNow = useRef(watching);
  watchingNow.current = watching;
  /* Whether a screen this pane was showing has gone, which is the one case it
     may wake a machine nobody asked it to: the person is looking at the
     desktop, and Daytona stopped it under them for being idle. Cleared once a
     screen is back, so a machine that will not stay up is not woken in a loop. */
  const screenLost = useRef(false);
  /* Whether the read in flight is the watching one, which only asks whether the
     machine is still up and must leave the live viewer alone. */
  const quietRead = useRef(false);
  const reading = useRef(false);
  /* The replay of a finished browser session, so a chapter press can seek it. */
  const recordingVideo = useRef<HTMLVideoElement | null>(null);
  /* How many times the pane has asked for a lost screen back without being
     told to. A wake answers while the desktop is still coming up behind it, so
     the first ask can fail on a machine that is on its way. */
  const recoveryTries = useRef(0);

  const resize = useCallback((clientX: number) => {
    const next = window.innerWidth - clientX;
    dragWidth.current = next;
    closeOnRelease.current = next <= CLOSE_DRAG_WIDTH;
    setWidth(next < MIN_WIDTH ? Math.max(0, Math.round(next)) : boundedWidth(next));
  }, [boundedWidth]);

  const startResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    widthBeforeDrag.current = width;
    resize(event.clientX);
  }, [resize, width]);

  const moveResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(event.clientX);
  }, [resize]);

  const finishResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const shouldClose = closeOnRelease.current;
    closeOnRelease.current = false;
    if (shouldClose) {
      onWidthChange?.(widthBeforeDrag.current);
      onClose();
    } else if (dragWidth.current !== null) {
      setWidth(boundedWidth(dragWidth.current));
    }
    dragWidth.current = null;
  }, [boundedWidth, onClose, onWidthChange]);

  const cancelResize = useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (dragWidth.current !== null) setWidth(boundedWidth(dragWidth.current));
    closeOnRelease.current = false;
    dragWidth.current = null;
  }, [boundedWidth]);

  const resizeWithKeyboard = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const current = width ?? event.currentTarget.closest(".computer")?.getBoundingClientRect().width ?? MIN_WIDTH;
    setWidth(boundedWidth(current + (event.key === "ArrowLeft" ? WIDTH_STEP : -WIDTH_STEP)));
  }, [boundedWidth, width]);

  useEffect(() => {
    if (accessRestricted) return;
    let live = true;
    // A request counts as handled only once a live read acts on it, so a read
    // that was replaced (or run twice in development) does not swallow it.
    const show = arrange.attempt > arranged.current ? arrange.screen : null;
    /* Someone switching between the browser and the desktop in quick
       succession wants the screen they stopped on, so a press that follows
       another closely waits a beat, and a further press replaces it. */
    const settle = show !== null && arrange.gap < ARRANGE_SETTLE_MS;
    const wake = wakeAttempt > wakesSent.current;
    let woke = false;
    let openedBrowser = false;
    let checkedBrowser = false;
    let mine = 0;
    /* A request is marked handled as it is sent, so a read that overlaps it
       does not send it twice, and handed back if the request fails, so the
       Reconnect that follows still asks the machine for that screen. */
    let unclaimed: number | null = null;
    const claim = () => {
      unclaimed = arranged.current;
      arranged.current = arrange.attempt;
    };
    const open = async () => {
      // New arrangements and effect replay await the same billed browser start.
      // A passive read during restoration would replace it with an empty view.
      const pending = browserOpening.current;
      const repair = lostLine.current ? recoveryRequest.current : null;
      if (arrange.screen === "browser" && pending?.sessionId === sessionId && pending.wakeAttempt === wakeAttempt &&
        pending.repair === repair && pending.recoverLostBrowser === lostLine.current && !repair?.controller.signal.aborted) {
        if (show === "browser") claim();
        woke = true;
        openedBrowser = true;
        return pending.promise;
      }
      if (show === "browser") {
        if (wake) wakesSent.current = wakeAttempt;
        claim();
        woke = true;
        openedBrowser = true;
        if (repair) recoveryAttempts.current++;
        const opening = { sessionId, wakeAttempt, repair, recoverLostBrowser: lostLine.current,
          promise: wakeComputer(sessionId, { show, recoverLostBrowser: lostLine.current,
          ...(repair ? { restart: repair.restart, signal: AbortSignal.any([repair.controller.signal, AbortSignal.timeout(BROWSER_RECOVERY_WAIT_MS)]) } : {}) }) };
        browserOpening.current = opening;
        try { return await opening.promise; }
        finally { if (browserOpening.current === opening) browserOpening.current = null; }
      }
      // A new wake takes a pending screen request with it rather than leaving it behind.
      if (wake) {
        wakesSent.current = wakeAttempt;
        woke = true;
        if (show === null) return wakeComputer(sessionId);
        claim();
        return wakeComputer(sessionId, { show });
      }
      // A known running desktop can be rearranged without asking first.
      const known = shownComputer.current;
      if (show === "desktop" && known?.state === "ready" && known.url !== null) {
        claim();
        woke = true;
        return wakeComputer(sessionId, { show });
      }
      const next = await getComputer(sessionId, undefined, driving(), screenRef.current === "browser" ? "browser" : undefined);
      const machine = next.computer;
      // A newer request replaced this one while it read, so it asks the machine for nothing.
      if (!live || read.current !== mine) return next;
      if (show !== null) claim();
      if (show === "desktop" && machine.state !== "disabled") {
        woke = true;
        // A screen already up is shown now; the wake only rearranges it.
        if (live && read.current === mine && machine.state === "ready" && machine.url !== null) {
          setComputer((shown) => keptScreen(shown, machine));
        }
        return wakeComputer(sessionId, { show });
      }
      // A desktop pane restored on its desktop is a person waiting on that desktop, whatever browser the chat also has.
      const restoredDesktop = initialScreen === "vm" && screenRef.current === "vm";
      if (
        (machine.state === "absent" || machine.state === "asleep") &&
        activeTool !== "browser" &&
        !watchingNow.current &&
        (restoredDesktop || (
          machine.browser == null &&
          initialScreen === null &&
          !(browserClosed && machine.browser !== undefined)
        ))
      ) {
        woke = true;
        return wakeComputer(sessionId);
      }
      return next;
    };
    const start = () => {
      refreshedAttempt.current = attempt;
      setBusy(true);
      setError(null);
      read.current += 1;
      mine = read.current;
      open()
        .then((next) => {
          if (!live || read.current !== mine) return;
          if (next.login !== undefined) setLogin(next.login);
          recoveryTries.current = 0;
          setRecovering(false);
          if (openedBrowser) setBrowserRetry(0);
          if (openedBrowser && lostLine.current) {
            const result = next.computer.browser?.recovery;
            if (result) setBrowserRecovery(result);
            else setBrowserRecovery(current => current?.state === "needed" ? undefined : current);
            checkedBrowser = result?.state !== "needed";
            // The owner's recovery ends with the first answer that needs no further restart.
            if (checkedBrowser) ownerRecovery.current = false;
            if (checkedBrowser) setMountGeneration((value) => value + 1);
            else setRetryingLost(false);
          }
          if (openedBrowser) lostLine.current = false;
          // A screen that came back answers a recovery wait still standing, so
          // the pane does not wake a machine it already brought back.
          setRetry(0);
          if (openedBrowser && next.computer.browser !== undefined) setManualBrowserOpen(true);
          // Rearranging a screen already up keeps the live viewer connected.
          setComputer((shown) => (show !== null ? keptScreen(shown, next.computer) : next.computer));
        })
        .catch((cause: unknown) => {
          if (unclaimed !== null && arranged.current === arrange.attempt) arranged.current = unclaimed;
          if (!live || read.current !== mine) return;
          /* Another operation, such as the agent's own recovery, holds the browser. That
             check never ran, so it does not spend the budget; the retry waits for it. */
          if (lostLine.current && browserOpenRetryable(cause) && recoveryAttempts.current > 0) recoveryAttempts.current--;
          if (lostLine.current && (recoveryRequest.current?.controller.signal.aborted || recoveryAttempts.current >= BROWSER_RECOVERY_ATTEMPTS)) {
            recoveryPaused.current = true;
            recoveryCapped.current = true;
            lostLine.current = false;
            setBrowserRetry(0);
            setRetryingLost(false);
            setRecovering(false);
            setRecoveryError(`Browser checks stopped. ${cause instanceof ApiError ? cause.message : "We could not confirm recovery. Check your connection, then try again."} No website action was repeated.`);
            return;
          }
          // A restart response can be lost after the restart succeeded. Reconcile
          // with a read check; never automatically repeat the confirmed restart.
          if (lostLine.current && recoveryRequest.current?.restart !== "check") {
            recoveryRequest.current = { controller: new AbortController(), restart: "check" };
          }
          if (lostLine.current && !browserOpenRetryable(cause) && !browserRecoveryRetryable(cause)) {
            recoveryPaused.current = true;
            lostLine.current = false;
            setBrowserRetry(0);
            setRetryingLost(false);
            setRecovering(false);
            if (computerAccessDenied(cause)) setError(cause instanceof Error ? cause : new Error(String(cause)));
            else setRecoveryError(cause instanceof Error ? cause.message : "The browser check could not finish. Try again when you are ready.");
            return;
          }
          if (openedBrowser && (browserOpenRetryable(cause) || (lostLine.current && browserRecoveryRetryable(cause)))) {
            setRecovering(true);
            setBrowserRetry((value) => value + 1);
            return;
          }
          /* A browser wake answers before the browser it started is ready, so
             its first failure is a cold start, not a verdict: it gets the same
             quiet retries a lost screen gets, and an error lands only once
             those run out. */
          if (!computerAccessDenied(cause) && recoveryTries.current < RECOVERY_TRIES
              && ((woke && openedBrowser) || recoveryTries.current > 0)) {
            if (recoveryTries.current === 0) {
              recoveryTries.current = 1;
              setRecovering(true);
            }
            setRetry((value) => value + 1);
            return;
          }
          recoveryTries.current = 0;
          lostLine.current = false;
          setRecovering(false);
          setError(cause instanceof Error ? cause : new Error(String(cause)));
        })
        .finally(() => {
          /* A read that started while this wake was in flight takes the answer,
             but not the waiting: leaving `busy` set would keep the pane starting
             forever, with reconnect disabled and nothing watching the screen. */
          if (!live) return;
          if (openedBrowser && !checkedBrowser) setRetryingLost(false);
          setBusy(false);
          if (checkedBrowser) setAttempt((value) => value === refreshedAttempt.current ? value : value + 1);
          if (woke) onBillingRefresh?.();
        });
    };
    const settling = settle ? setTimeout(start, ARRANGE_SETTLE_MS) : null;
    if (!settle) start();
    return () => {
      live = false;
      if (settling !== null) clearTimeout(settling);
    };
  }, [accessRestricted, sessionId, wakeAttempt, arrange, onBillingRefresh]);

  useEffect(() => {
    if (accessRestricted || refreshedAttempt.current === attempt) return;
    if (lostLine.current && browserOpening.current?.sessionId === sessionId) return;
    refreshedAttempt.current = attempt;
    let live = true;
    read.current += 1;
    const mine = read.current;
    const quiet = quietRead.current;
    quietRead.current = false;
    reading.current = true;
    /* The read holds the watching tick back, so it cannot hold it back forever:
       a request that never answers is given up on rather than left connected,
       so a run of stalled reads cannot pile sockets up behind the pane. */
    const given = new AbortController();
    const stalled = setTimeout(() => {
      if (read.current === mine) reading.current = false;
      given.abort();
    }, READ_STALL_MS);
    getComputer(sessionId, given.signal, driving(), screenRef.current === "browser" ? "browser" : undefined)
      .then((next) => {
        if (!live || read.current !== mine) return;
        if (next.login !== undefined) setLogin(next.login);
        // A read that worked answers the last one that did not, so the error it
        // left goes with it rather than outliving the failure.
        setComputer((shown) => (quiet ? keptScreen(shown, next.computer) : next.computer));
        setError(null);
      })
      .catch((cause: unknown) => {
        // The pane gave up on this read itself, so it is not news to report.
        if (!live || read.current !== mine || given.signal.aborted) return;
        // A busy or still-starting browser answers the next read; the screen stays as it is.
        if (browserOpenRetryable(cause)) {
          setTimeout(() => { if (live) setAttempt((value) => value + 1); }, POLL_MS);
          return;
        }
        setError(cause instanceof Error ? cause : new Error(String(cause)));
      })
      .finally(() => {
        clearTimeout(stalled);
        if (read.current === mine) reading.current = false;
      });
    return () => {
      live = false;
    };
  }, [accessRestricted, sessionId, attempt]);

  useEffect(() => {
    if (accessRestricted) return;
    const startedWatching = watching && !wasWatching.current;
    const finishedWatching = !watching && wasWatching.current;
    if (finishedWatching && waitingBrowser) {
      // Preserve the final read through an in-flight request or a hidden tab.
      const finish = () => {
        if (!wasWatching.current || busy || document.visibilityState !== "visible") return;
        wasWatching.current = false;
        setAttempt((count) => count + 1);
      };
      finish();
      document.addEventListener("visibilitychange", finish);
      return () => document.removeEventListener("visibilitychange", finish);
    }
    wasWatching.current = watching;
    if (startedWatching && !busy) setAttempt((count) => count + 1);
  }, [accessRestricted, busy, watching, waitingBrowser]);

  useEffect(() => {
    const noPendingScreen = !watching && !(pendingBrowser && onBrowser) && !finishingRecording;
    const finishedBrowser = closedBrowser && onBrowser && !finishingRecording;
    const settledComputer = !waitingBrowser && !finishingRecording
      && (computer?.state === "ready" || computer?.state === "disabled" || computer?.state === "unavailable");
    if (accessRestricted || restoreFailed || (!restoring && (noPendingScreen || finishedBrowser || (busy && waitingBrowser) || settledComputer))) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !reading.current) setAttempt((count) => count + 1);
    }, restoring ? 1_000 : POLL_MS);
    return () => clearInterval(timer);
  }, [accessRestricted, busy, restoring, restoreFailed, watching, computer, waitingBrowser, closedBrowser, onBrowser, pendingBrowser, finishingRecording]);

  const expiredRestoreRetried = useRef(false);
  useEffect(() => {
    if (!restoreExpired) { expiredRestoreRetried.current = false; return; }
    if (accessRestricted || busy || !onBrowser || closedBrowser || expiredRestoreRetried.current) return;
    // Passive reads cannot claim a replacement lease. Retry through the same
    // owner opening route, once per interruption, while input stays fenced.
    expiredRestoreRetried.current = true;
    setArrange((current) => ({ screen: "browser", attempt: current.attempt + 1, at: performance.now(), gap: Infinity }));
  }, [accessRestricted, busy, closedBrowser, onBrowser, restoreExpired]);

  const browserEnded = !accessRestricted && computer !== null && onBrowser && waitingBrowser
    && !preparingBrowser && !closedBrowser && error === null;
  const sawLiveBrowser = useRef(false);
  const sawDrivingTurn = useRef(false);
  const resumeAsked = useRef(false);
  if (watching || activeTool !== null) sawDrivingTurn.current = true;
  if (browserAvailable) {
    sawLiveBrowser.current = true;
    resumeAsked.current = false;
  }
  useEffect(() => {
    if (closing || !browserEnded || resumeAsked.current || login?.phase === "cancelled") return;
    const arriving = !sawLiveBrowser.current;
    if (arriving && sawDrivingTurn.current) return;
    const resume = (event?: Event) => {
      if (resumeAsked.current || browserOpening.current?.sessionId === sessionId || document.visibilityState !== "visible") return;
      const target = event?.target as { closest?: (selector: string) => unknown } | null | undefined;
      if (typeof target?.closest === "function" && target.closest(".computer-empty-action, .computer-empty-quiet, .computer-toggle, .computer-resizer") !== null) return;
      resumeAsked.current = true;
      setArrange((current) => ({ screen: "browser", attempt: current.attempt + 1, at: performance.now(), gap: Infinity }));
    };
    if (arriving) resume();
    const inputs = arriving ? [] : ["pointerdown", "keydown", "focus"] as const;
    for (const name of inputs) window.addEventListener(name, resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      for (const name of inputs) window.removeEventListener(name, resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [browserEnded, closing, login?.phase, sessionId]);

  /*
   * A machine Daytona stopped for being idle takes its desktop with it, and
   * the viewer's connection drops with it. Reading the state while the screen
   * is up is what notices, so the pane can replace a dead viewer rather than
   * leave the person watching a frozen screen.
   *
   * Only while the tab is in front, and never over a read still running: a pane
   * left open in a background tab would otherwise poll, and then wake, a
   * computer nobody is watching, and a slow read would collect a tick's worth
   * of requests behind it. The clock keeps running while the tab is behind, so
   * the first tick after the person comes back reads the machine rather than
   * leaving the pane watching nothing.
   */
  useEffect(() => {
    if (accessRestricted || (computer?.state !== "ready" && computer?.state !== "unavailable") || busy || waitingBrowser || (closedBrowser && onBrowser)) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible" || reading.current) return;
      quietRead.current = true;
      setAttempt((count) => count + 1);
    }, WATCH_POLL_MS);
    return () => clearInterval(timer);
  }, [accessRestricted, busy, computer, attempt, waitingBrowser, closedBrowser, onBrowser]);

  /* A dropped connection is read from the machine's state rather than trusted
     on its own, because a viewer url that ran out drops it too. The read waits
     a moment so a machine refusing every connection is asked about at a walk,
     not in a loop of fresh urls. */
  const dropped = useRef<ReturnType<typeof setTimeout> | null>(null);
  /* A dropped line is usually a blip, but it is also how a browser the idle
     sweep stopped looks. One read, even from a hidden tab, finds out which, so
     a stopped browser shows as stopped instead of being reconnected to and
     then restarted by a recovery check. */
  const browserDropped = useCallback(() => {
    if (accessRestricted || busy || lostLine.current || reading.current) return;
    setAttempt((count) => count + 1);
  }, [accessRestricted, busy]);

  const screenDropped = useCallback(() => {
    if (accessRestricted || dropped.current !== null) return;
    dropped.current = setTimeout(() => {
      dropped.current = null;
      quietRead.current = false;
      setAttempt((count) => count + 1);
    }, DROP_READ_MS);
  }, [accessRestricted]);
  useEffect(() => {
    if (accessRestricted && dropped.current !== null) {
      clearTimeout(dropped.current);
      dropped.current = null;
    }
    return () => {
      if (dropped.current !== null) clearTimeout(dropped.current);
    };
  }, [accessRestricted]);

  const screenShown = computer?.state === "ready" && computer.url !== null;
  useEffect(() => {
    if (onBrowser) screenLost.current = false;
    else if (screenShown) screenLost.current = true;
  }, [screenShown, onBrowser]);

  /*
   * Brings the desktop back without being asked, because the person already
   * asked by having the pane open, and says nothing about having done it: the
   * pane's own waiting state is the whole message.
   */
  useEffect(() => {
    if (accessRestricted || busy || error !== null || onBrowser || (activeTool === "browser" && screen !== "vm")) return;
    if (computer?.state !== "asleep" && computer?.state !== "absent") return;
    if (!screenLost.current || document.visibilityState !== "visible") return;
    screenLost.current = false;
    recoveryTries.current = 1;
    setRecovering(true);
    setWakeAttempt((value) => value + 1);
  }, [accessRestricted, busy, computer, error, onBrowser, activeTool, screen]);

  /*
   * A wake answers as soon as Daytona has started the machine, while the
   * desktop behind it is still coming up, so one refused wake is a machine on
   * its way rather than a machine that is gone. Asking again a few times keeps
   * the pane waiting quietly instead of printing a failure the person can do
   * nothing with.
   */
  useEffect(() => {
    /* A browser already live has nothing to recover: its retry would only buy
       the VM a wake nobody asked for. Everything short of live, an awaited
       first page or a replay, is exactly the wake the recovery was started
       for. */
    if (accessRestricted || retry === 0 || (onBrowser && browserAvailable)
        || (activeTool === "browser" && screen !== "vm")) return;
    const timer = setTimeout(() => {
      if (document.visibilityState !== "visible") {
        recoveryTries.current = 0;
        setRecovering(false);
        return;
      }
      recoveryTries.current += 1;
      setWakeAttempt((value) => value + 1);
    }, RECOVERY_RETRY_MS);
    return () => clearTimeout(timer);
  }, [accessRestricted, retry, onBrowser, browserAvailable, activeTool, screen]);

  /* Asks for the browser again after a backoff, only while the tab is in front. */
  useEffect(() => {
    if (accessRestricted || browserRetry === 0) return;
    if (lostLine.current && !recoveryContinues) {
      lostLine.current = false;
      setBrowserRetry(0);
      setRetryingLost(false);
      setRecovering(false);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const ask = () => {
      // The person moved to the desktop, so the browser is no longer what they are waiting for.
      if (screenRef.current === "vm") { setRecovering(false); setBrowserRetry(0); return; }
      if (document.visibilityState !== "visible") { timer = setTimeout(ask, BROWSER_RETRY_MS); return; }
      setArrange((current) => ({ screen: "browser", attempt: current.attempt + 1, at: performance.now(), gap: Infinity }));
    };
    timer = setTimeout(ask, Math.min(BROWSER_RETRY_MAX_MS, BROWSER_RETRY_MS * 2 ** Math.min(browserRetry - 1, 4)));
    return () => clearTimeout(timer);
  }, [accessRestricted, recoveryContinues, browserRetry]);

  // noVNC owns the live connection. Remounting it opens a fresh connection
  // without waking or replacing the customer's persistent computer. When there
  // is no desktop yet, it retries the read. A stopped browser requires an
  // explicit live start rather than another read of the same recording.
  const reconnectView = useCallback(() => {
    if (accessRestricted) return;
    if (onBrowser && (!browserAvailable || restoreFailed || restoreExpired)) {
      if (browserAvailable) {
        read.current += 1;
        setMountGeneration((value) => value + 1);
      }
      setArrange((current) => ({ screen: "browser", attempt: current.attempt + 1, at: performance.now(), gap: Infinity }));
      return;
    }
    if (!onBrowser && (error !== null || computer?.state === "absent" || computer?.state === "asleep")) {
      setWakeAttempt((value) => value + 1);
      return;
    }
    read.current += 1;
    setMountGeneration((value) => value + 1);
    setAttempt((value) => value + 1);
  }, [accessRestricted, browserAvailable, computer, error, onBrowser, restoreFailed, restoreExpired]);

  /* The line to a live browser was lost. The provider can still call that browser active
     while it answers nothing, so Retry asks the server to check it. Recovery
     then restarts only the resource the server found unresponsive. Everything else about reopening is the usual open.
     The check is the server's one function. The pane never judges the browser itself. */
  const retryLostBrowser = useCallback((automatic = false, restart?: "page" | "browser") => {
    if (accessRestricted || busy || lostLine.current || (automatic && (recoveryPaused.current || (browserRecovery?.state === "needed" && !restart)))) return;
    if (automatic && recoveryReadyAt.current !== null && Date.now() - recoveryReadyAt.current >= BROWSER_RECOVERY_STABLE_MS) recoveryAttempts.current = 0;
    if (automatic && recoveryAttempts.current >= BROWSER_RECOVERY_ATTEMPTS) {
      recoveryPaused.current = true;
      recoveryCapped.current = true;
      setRetryingLost(false);
      setRecoveryError("Browser checks stopped because the page could not become usable.");
      return;
    }
    recoveryPaused.current = false;
    recoveryCapped.current = false;
    if (!automatic) { recoveryAttempts.current = 0; ownerRecovery.current = true; }
    recoveryReadyAt.current = null;
    setRecoveryError(null);
    recoveryRequest.current = { controller: new AbortController(), ...(restart ? { restart } : {}) };
    lostLine.current = true;
    setRetryingLost(true);
    restoreInputControl.current ||= controlled;
    setControlled(false);
    setControlOffered(true);
    /* Keep this viewer until the checked address arrives. Even a healthy
       browser with the same address needs a fresh viewer then. */
    reading.current = false;
    read.current += 1;
    setArrange((current) => ({ screen: "browser", attempt: current.attempt + 1, at: performance.now(), gap: Infinity }));
  }, [accessRestricted, busy, browserRecovery, controlled]);

  // The lifecycle chooses the smallest failed resource. Continue its recovery
  // automatically; a failed or lost restart reply is reconciled by a check.
  useEffect(() => {
    if (!recoveryContinues || busy || browserRecovery?.state !== "needed" || recoveryPaused.current) return;
    retryLostBrowser(true, browserRecovery.scope);
  }, [recoveryContinues, busy, browserRecovery, retryLostBrowser]);

  const stopRecovery = useCallback(() => {
    recoveryPaused.current = true;
    ownerRecovery.current = false;
    recoveryRequest.current?.controller.abort();
    lostLine.current = false;
    read.current++;
    setBusy(false);
    setBrowserRetry(0);
    setRetryingLost(false);
    setRecovering(false);
    setRecoveryError("Browser checks stopped. A restart that had already started may still finish. Earlier website actions were not repeated.");
  }, []);

  useEffect(() => {
    if (!browserRecoveryAllowed || busy || error !== null || closedBrowser || !onBrowser
      || computer?.browser?.recoverable !== true || lostLine.current) return;
    const recover = () => { if (document.visibilityState === "visible") retryLostBrowser(true); };
    recover();
    document.addEventListener("visibilitychange", recover);
    return () => document.removeEventListener("visibilitychange", recover);
  }, [browserRecoveryAllowed, busy, closedBrowser, computer?.browser?.recoverable, error, onBrowser, retryLostBrowser]);

  const showHeader = !accessRestricted && onBrowser && (restoreFailed || restoreExpired || browserRecording !== null);
  return (
    <aside
      className={`computer${closing ? " pane-closing" : ""}${animate?"":" pane-no-enter"}`}
      aria-label="Computer"
      aria-busy={busy}
      style={width === null ? undefined : ({ "--computer-width": `${width}px` } as CSSProperties)}
    >
      <Hint label="Drag to resize. Drag right to close.">
        <div
          aria-label="Resize computer pane"
          aria-orientation="vertical"
          aria-valuemin={MIN_WIDTH}
          aria-valuenow={width ?? 360}
          className="computer-resizer"
          role="separator"
          tabIndex={0}
          onKeyDown={resizeWithKeyboard}
          onPointerCancel={cancelResize}
          onPointerDown={startResize}
          onPointerMove={moveResize}
          onPointerUp={finishResize}
        />
      </Hint>
      <div className="computer-views" role="tablist" aria-label="Computer views">
        {(["browser", "vm"] as const).map((view) => (
          <button
            key={view}
            id={`${viewId}-${view}`}
            aria-controls={`${viewId}-panel`}
            aria-selected={shownScreen === view}
            className="computer-view-tab"
            disabled={accessRestricted}
            role="tab"
            tabIndex={shownScreen === view ? 0 : -1}
            type="button"
            onClick={() => { if (shownScreen !== view) selectScreen(view); }}
            onKeyDown={(event) => {
              const next = event.key === "Home" ? "browser" : event.key === "End" ? "vm"
                : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (view === "browser" ? "vm" : "browser") : null;
              if (next === null) return;
              event.preventDefault();
              if (shownScreen !== next) selectScreen(next);
              document.getElementById(`${viewId}-${next}`)?.focus();
            }}
          >
            {view === "browser" ? <GlobeIcon /> : <MonitorIcon />}
            {view === "browser" ? "Browser" : "Computer"}
          </button>
        ))}
      </div>
      <div className="computer-view" role="tabpanel" id={`${viewId}-panel`} aria-labelledby={`${viewId}-${shownScreen}`}>
      {showHeader && <header className="computer-head">
        {!accessRestricted && onBrowser && (restoreFailed || restoreExpired) && <button type="button" className="surface-reconnect-view" disabled={busy} onClick={reconnectView}>Retry saved website access</button>}
        {!accessRestricted && onBrowser && browserRecording !== null && (
          <>
            <span className="computer-note">Recorded browser</span>
            <button aria-label="Start live browser" className="surface-reconnect-view" disabled={busy} onClick={reconnectView} type="button">{busy ? "Starting browser..." : "Start live browser"}</button>
          </>
        )}
      </header>}
      {!accessRestricted && error !== null && (!(onBrowser && !browserAvailable) || browserRecording !== null) && <p className="computer-error">{error.message}</p>}
      {!accessRestricted && !onBrowser && error !== null && <button className="computer-empty-action" disabled={busy} onClick={reconnectView} type="button">Try again</button>}
      {accessRestricted ? (
        <div className="computer-empty" role="status" aria-label="Computer access restricted">
          <div className="computer-empty-card">
            <p className="computer-note">Only the chat owner can open its browser or computer.</p>
            <div className="computer-empty-actions">
              <button className="computer-empty-quiet" onClick={onClose} type="button">Back to chat</button>
            </div>
          </div>
        </div>
      ) : onBrowser && browserAvailable ? (
        /* With the control address the pane draws and drives the screen
           itself; without it the provider's hosted page mounts as a frame,
           which is the same screen minus a working keyboard. */
        <div className="computer-stage">
          {browserControlUrl !== null ? (
            <BrowserScreen controlUrl={browserControlUrl}
              noticeTarget={noticeTarget}
              scope={browserTabScope}
              interactive={controlled}
              veiled={controlOffered}
              restoring={restoring}
              restoreFailed={restoreFailed}
              key={`${browserControlUrl}:${mountGeneration}`}
              startupTiming={computer?.browser?.startupTiming}
              initialImage={computer?.browser?.initialImage ?? (lastBrowserFrame.current?.controlUrl === browserControlUrl ? lastBrowserFrame.current.data : undefined)}
              onFrame={(frame) => { lastBrowserFrame.current = { controlUrl: browserControlUrl, data: frame.data }; }}
              sessionId={sessionId}
              traceId={computer?.browser?.traceId}
              onInput={() => { lastBrowserInputAt.current = Date.now(); }}
              retrying={retryingLost || (recovering && lostLine.current)}
              onLost={() => retryLostBrowser()}
              onDropped={browserDropped}
              recovery={browserRecovery}
              recoveryError={recoveryError ?? undefined}
              restarting={retryingLost && recoveryRequest.current?.restart !== "check" ? recoveryRequest.current?.restart : undefined}
              onStopRecovery={stopRecovery}
              onDismissRecovery={() => { recoveryPaused.current = true; recoveryCapped.current = false; ownerRecovery.current = false; setBrowserRecovery(undefined); setRecoveryError(null); }}
              onRecover={browserRecoveryAllowed && !recoveryPaused.current && browserRecovery?.state !== "needed" && !busy && !(recovering && lostLine.current) ? () => retryLostBrowser(true) : undefined}
              onReady={() => { if (!busy) { setRetryingLost(false); recoveryReadyAt.current ??= Date.now(); if (recoveryCapped.current) { recoveryCapped.current = false; recoveryPaused.current = false; setRecoveryError(null); } if (browserRecovery?.state === "needed") { setBrowserRecovery(undefined); recoveryPaused.current = false; } if (restoreInputControl.current) { restoreInputControl.current = false; setControlled(true); setControlOffered(false); } } }}
              onBackgroundChange={browserBackgroundChanged}
            />
          ) : browserUrl !== null ? (
            <iframe
              aria-label="Remote browser screen"
              className="computer-screen browser-screen"
              key={`${browserUrl}:${mountGeneration}`}
              src={browserUrl}
              title="Remote browser screen"
            />
          ) : null}
          {controlOffered && !restoring && <TakeControl onTake={() => { setControlOffered(false); setControlled(true); }} />}
        </div>
      ) : onBrowser && browserRecording !== null ? (
        /* The browser is gone; the provider's recorded session takes the same
           screen, with the model's flagged moments as chapters that seek. */
        <div className="computer-stage browser-recording-stage">
          <video
            aria-label="Recorded browser session"
            className="computer-screen browser-screen"
            controls
            key={`${recordingUrl}:${mountGeneration}`}
            ref={recordingVideo}
            onError={() => {
              /* A pinned URL outlived its signature: mark it dead so it is
                 never re-pinned, and ask for a fresh read to re-sign one - on a
                 settled session no poller is running, so the read is the only
                 way a new URL ever arrives. Bounded per replay: a video that
                 keeps failing is gone, not stale. */
              failedRecordingUrl.current = pinnedRecording.current?.url ?? null;
              pinnedRecording.current = null;
              setMountGeneration((generation) => generation + 1);
              const generation = browserRecording?.generation ?? -1;
              if (recordingRereads.current.generation !== generation) {
                recordingRereads.current = { generation, count: 0 };
              }
              if (recordingRereads.current.count < 2) {
                recordingRereads.current.count += 1;
                setAttempt((count) => count + 1);
              }
            }}
            onPlaying={() => {
              /* Playback working proves the last errors were transient, so the
                 next dead URL gets a fresh pair of reads rather than running
                 out a budget spent on earlier ones. */
              recordingRereads.current.count = 0;
            }}
            src={recordingUrl ?? undefined}
            title="Recorded browser session"
          />
          {browserRecording.marks.length > 0 && (
            <div className="browser-recording-marks" role="navigation" aria-label="Recording chapters">
              {browserRecording.marks.map((mark, index) => (
                <button
                  className="browser-recording-mark"
                  key={`${mark.offsetSeconds}-${index}`}
                  onClick={() => {
                    const video = recordingVideo.current;
                    if (video !== null) {
                      video.currentTime = mark.offsetSeconds;
                      video.play().catch(() => undefined);
                    }
                  }}
                  title={formatMarkTime(mark.offsetSeconds)}
                  type="button"
                >{mark.label}</button>
              ))}
            </div>
          )}
        </div>
      ) : onBrowser && (waitingBrowser || closedBrowser || finishingRecording || error !== null) ? (
        <div className="computer-empty" role="status" aria-label={error !== null ? "Browser unavailable" : finishingRecording ? "Finishing the recording" : preparingBrowser ? "Opening browser" : "Browser not open"}>
          <div className="computer-empty-card">
            {(preparingBrowser || finishingRecording) && <PuffleLoading decorative size="sm" />}
            {/* A browser that stopped, was closed, or never started is not an
                error: it opens again with one click, and nothing is lost. */}
            <p className="computer-note">{error !== null ? error.message : finishingRecording ? "Finishing the recording. The replay appears here when it's ready."
              : preparingBrowser ? (browserRetry >= 3 ? "Opening browser. This is taking longer than usual." : "Opening browser")
              : sawLiveBrowser.current ? "The browser turned off because nothing was using it. It opens again when you click or type here."
              : "The browser is not open."}</p>
            {/* Try again starts the requested browser or retries a failed
                state read. Back to chat remains available without starting it. */}
            {!preparingBrowser && !finishingRecording && (
              <div className="computer-empty-actions">
                <button className="computer-empty-action" onClick={reconnectView} type="button">{error !== null ? "Try again" : "Open browser"}</button>
                <button className="computer-empty-quiet" onClick={onClose} type="button">Back to chat</button>
              </div>
            )}
          </div>
        </div>
      ) : computer?.state === "ready" && computer.url !== null ? (
        <div className="computer-stage">
          <ComputerScreen key={`${computer.url}:${mountGeneration}`} url={computer.url} onDisconnect={screenDropped}
            sessionId={sessionId} startupTraceId={computer.startupTraceId} requestStartedAt={computer.requestStartedAt} />
          {controlOffered && screen !== "vm" && <TakeControl onTake={() => setControlOffered(false)} />}
        </div>
      ) : (
        <div className="computer-empty">
          <div className="computer-empty-card">
            {/* One quiet mark for waiting, and only while something is coming up:
                a ring that breathes, not a dashed circle sitting still. */}
            {starting(computer, busy || recovering, watching, error) && <PuffleLoading decorative size="sm" />}
            <p className="computer-note">{explain(computer, busy || recovering, watching, screen === "browser")}</p>
          </div>
        </div>
      )}
      </div>
    </aside>
  );
}

/**
 * A veil over a live screen the person has only come to look at. It swallows
 * the first click, so that click lifts the veil rather than landing on the page.
 */
function TakeControl({ onTake }: { onTake: () => void }) {
  return (
    <button aria-label="Take control of the browser" title="Take control" className="computer-take-control" onClick={onTake} type="button">
      <span className="computer-take-control-mark" aria-hidden="true"><PointerIcon /></span>
    </button>
  );
}

/** mm:ss for a chapter's tooltip, so a named moment also says when it lands. */
function formatMarkTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = whole % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/**
 * Whether the server said the browser is on its way rather than failed: a
 * cancelled task still stopping, or a sign-in browser still starting. The pane
 * waits for it however long it takes. Other failures keep the quiet retry budget.
 */
function browserOpenRetryable(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 409 && cause.details?.retryable === true;
}

function browserRecoveryRetryable(cause: unknown): boolean {
  return cause instanceof TypeError || (cause instanceof ApiError && (cause.status === 408 || cause.status === 429 || cause.status >= 500));
}

function computerAccessDenied(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 403 && cause.message === "read_only";
}

/**
 * Whether the desktop is on its way, which is the only state worth animating.
 * A read that failed left `computer` null without anything coming up, so an
 * error stops the mark rather than spinning forever next to its own message.
 */
function starting(computer: Computer | null, busy: boolean, watching: boolean, error: Error | null): boolean {
  if (error !== null) return false;
  if (busy || computer === null) return true;
  if (computer.state === "unavailable") return false;
  return watching && computer.state !== "disabled";
}

/**
 * Keeps the screen the person is watching across a read that only asked whether
 * the machine is still up.
 *
 * Reading a ready computer mints a fresh signed viewer url every time, and
 * adopting it would remount noVNC and interrupt the live viewer, so the url in
 * hand is kept while it is the same machine and has time left on it. Everything
 * else stays fresh, including a remote browser that became ready after the VM.
 */
function keptScreen(shown: Computer | null, next: Computer): Computer {
  if (shown === null || shown.state !== "ready" || next.state !== "ready") return next;
  if (shown.url === null || next.url === null || shown.name !== next.name) return next;
  const expires = shown.expiresAt === null || shown.expiresAt === undefined ? 0 : Date.parse(shown.expiresAt);
  if (Number.isNaN(expires) || expires - Date.now() < URL_RENEW_MS) return next;
  return { ...next, url: shown.url, expiresAt: shown.expiresAt,
    startupTraceId: shown.startupTraceId, requestStartedAt: shown.requestStartedAt };
}

function explain(computer: Computer | null, busy: boolean, watching: boolean, browser: boolean): string {
  if (!busy && computer?.state === "unavailable") return "Cannot reach the desktop right now. Close and reopen the computer to try again.";
  if (watching) return "Puffle is working. The active screen appears here when ready.";
  if (busy) return browser ? "Opening the browser." : "Starting the desktop.";
  if (computer === null) return "";
  if (computer.state === "disabled") return "This workspace has no computer.";
  if (computer.state === "absent") return "Starting the desktop.";
  return "Waking the desktop.";
}
