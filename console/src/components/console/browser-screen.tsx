"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PuffleLoading } from "@/components/puffle-loading";
import { openBrowserScreen, type BrowserTabScope, type BrowserScreenFrame, type BrowserScreenSession, type BrowserScreenStartupTiming, type BrowserScreenStatus } from "@/lib/browser-screen";
import type { BrowserRecovery } from "../../../../agent/lib/browser-cloud-unresponsive";
import type { BrowserStartupTiming } from "../../../../agent/lib/browser-startup-timing";
import { browserViewerMetric } from "@/lib/browser-viewer-telemetry";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The cloud browser's live screen, drawn and driven over the pane's own
 * control channel.
 *
 * The provider's hosted page does this job inside an iframe the pane cannot
 * reach into, and its key handling loses keystrokes: nothing registers while
 * its viewer is unfocused, and nothing during an IME composition. Drawing the
 * frames and sending the input ourselves is what makes typing on it correct:
 * every key lands once, in order, Backspace included, and a dropped line is
 * retried instead of ending the session.
 *
 * The pane keeps its own screencast because the input mapping needs the
 * frame's own geometry: a click's page coordinates come from the frame
 * metadata, which only exists on the channel that drew the frame.
 */

/** How many times one pane phase, such as a stall reconnect, is reported per viewer. */
const VIEWER_METRIC_REPEATS = 5;
/** Pointer moves are coalesced so a sweep sends the latest point, not a queue of stale ones. */
const POINTER_MOVE_MS = 30;
/** How long a pane resize waits before the frames are re-requested at the new size. */
const RESIZE_SETTLE_MS = 250;

const MOD_ALT = 1;
const MOD_CTRL = 2;
const MOD_META = 4;
const MOD_SHIFT = 8;

/** A frame-sized placeholder over the stage until the browser's first live frame draws. */
function BrowserSkeleton() {
  return (
    <div aria-hidden="true" className="browser-live-skeleton chat-skeleton-fade-in">
      <Skeleton className="browser-live-skeleton-frame" />
    </div>
  );
}

function modifiersOf(event: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (event.altKey ? MOD_ALT : 0) | (event.ctrlKey ? MOD_CTRL : 0) | (event.metaKey ? MOD_META : 0) | (event.shiftKey ? MOD_SHIFT : 0);
}

/** The character a key press inserts, when it inserts one. */
function textOf(event: { key: string; ctrlKey: boolean; metaKey: boolean }): string | undefined {
  if (event.ctrlKey || event.metaKey) return undefined;
  if (event.key === "Enter") return "\r";
  return event.key.length === 1 ? event.key : undefined;
}

function mouseButton(button: number): "left" | "middle" | "right" {
  return button === 1 ? "middle" : button === 2 ? "right" : "left";
}

interface BrowserScreenProps {
  controlUrl: string;
  interactive: boolean;
  veiled: boolean;
  restoring?: boolean;
  restoreFailed?: boolean;
  retrying?: boolean;
  initialImage?: string;
  startupTiming?: BrowserStartupTiming;
  scope?: BrowserTabScope;
  onInput?: () => void;
  onFrame?: (frame: BrowserScreenFrame) => void;
  onLost: () => void;
  /** The line dropped. The pane asks the server whether the browser still exists before the reconnects run out. */
  onDropped?: () => void;
  onRecover?: () => void;
  onReady?: () => void;
  recovery?: BrowserRecovery;
  recoveryError?: string;
  restarting?: "page" | "browser";
  onStopRecovery?: () => void;
  onDismissRecovery?: () => void;
  onBackgroundChange?: (background: boolean) => void;
  sessionId?: string;
  traceId?: string;
  /** Recovery and connection updates belong beside the conversation. */
  noticeTarget?: HTMLElement | null;
}

export function BrowserScreen({
  controlUrl, interactive, veiled, restoring = false, restoreFailed = false,
  retrying = false, initialImage, startupTiming: latestStartupTiming, scope,
  onInput, onFrame: onVisibleFrame, onLost, onDropped, onRecover, onReady, recovery,
  recoveryError, restarting, onStopRecovery, onDismissRecovery,
  onBackgroundChange, sessionId, traceId, noticeTarget
}: BrowserScreenProps) {
  // The open request's trace, kept for this viewer so polls without one do not drop it.
  const telemetry = useRef({ sessionId, traceId });
  telemetry.current = { sessionId, traceId: traceId ?? telemetry.current.traceId };
  // Passive state polling omits launch timings. Retain the measurement for this
  // viewer so a later state read cannot erase the result before it is inspected.
  const startup = useRef({ controlUrl, timing: latestStartupTiming });
  if (startup.current.controlUrl !== controlUrl || latestStartupTiming !== undefined) {
    startup.current = { controlUrl, timing: latestStartupTiming };
  }
  const startupTiming = startup.current.timing;
  const initial = useRef({ controlUrl, data: initialImage });
  if (initial.current.controlUrl !== controlUrl || initialImage !== undefined) initial.current = { controlUrl, data: initialImage };
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const session = useRef<BrowserScreenSession | null>(null);
  const controlWanted = useRef(interactive);
  const frameRef = useRef<BrowserScreenFrame | null>(null);
  const visibleFrame = useRef(onVisibleFrame);
  visibleFrame.current = onVisibleFrame;
  const onLostRef = useRef(onLost);
  onLostRef.current = onLost;
  const onDroppedRef = useRef(onDropped);
  onDroppedRef.current = onDropped;
  const onRecoverRef = useRef(onRecover);
  onRecoverRef.current = onRecover;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const automaticRecovery = onRecover !== undefined && !restoring && !restoreFailed;
  const restoringViewer = useRef(retrying);
  /* The next control grant comes from a recovery restoring control, not from the person. */
  const restoredGrant = useRef(false);
  const onBackgroundRef = useRef(onBackgroundChange);
  onBackgroundRef.current = onBackgroundChange;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [frame, setFrame] = useState<BrowserScreenFrame | null>(null);
  const [status, setStatus] = useState<BrowserScreenStatus>("connecting");
  const live = status === "live";
  const background = status === "background";
  const unresponsive = status === "unresponsive";
  const accessUnavailable = status === "ownership_unverified";
  const [checkingSeconds, setCheckingSeconds] = useState(0);
  useEffect(() => {
    setCheckingSeconds(0);
    if (!retrying) return;
    const timer = setInterval(() => setCheckingSeconds(value => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [retrying]);
  // A socket and JPEG bytes can arrive before the browser can draw the image.
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const [liveImageLoaded, setLiveImageLoaded] = useState(false);
  const inputBlocked = retrying || restoring || veiled || !live || !liveImageLoaded;
  const firstLoadedAt = useRef<number | null>(null);
  const [viewerMs, setViewerMs] = useState<number | null>(null);
  const [viewerTiming, setViewerTiming] = useState<BrowserScreenStartupTiming>({});
  const move = useRef<{ x: number; y: number; buttons: number; modifiers: number } | null>(null);
  const moveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const composing = useRef(false);
  /* A release off the stage ends a drag only when a drag started on it:
     clicks elsewhere in the console must not reach or count as remote input. */
  const dragging = useRef(false);

  const recordLoadedImage = (isLiveImage: boolean) => {
    setLoadedUrl(controlUrl);
    setLiveImageLoaded(isLiveImage);
    if (firstLoadedAt.current === null) {
      firstLoadedAt.current = performance.now();
      if (startupTiming?.receivedAt !== undefined) setViewerMs(firstLoadedAt.current - startupTiming.receivedAt);
    }
  };

  useEffect(() => {
    if (live && liveImageLoaded) {
      if (restoringViewer.current) restoredGrant.current = true;
      restoringViewer.current = false;
      onReadyRef.current?.();
    }
  }, [live, liveImageLoaded, retrying]);

  // A viewer cannot repair a provider browser. Ask its owner to run the server's
  // health check, including when the socket lives but the page stays frozen.
  useEffect(() => {
    if (!automaticRecovery || restoring || restoreFailed || (status !== "lost" && status !== "unresponsive" && status !== "ownership_unverified")) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") {
        timer = setTimeout(() => onRecoverRef.current?.(), 2_000);
      }
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", schedule); };
  }, [automaticRecovery, retrying, restoring, restoreFailed, status]);

  // Closing a frozen foreground tab can expose another chat's tab. Restore this
  // chat's view after the check, without focusing the stage or allowing input.
  useEffect(() => {
    if (!automaticRecovery || !restoringViewer.current || !retrying || status !== "background") return;
    const showOwnedPage = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) session.current?.takeControl();
    };
    showOwnedPage();
    window.addEventListener("focus", showOwnedPage);
    return () => window.removeEventListener("focus", showOwnedPage);
  }, [automaticRecovery, retrying, status]);

  useEffect(() => {
    let disposed = false;
    frameRef.current = null;
    setFrame(null);
    setStatus("connecting");
    onBackgroundRef.current?.(false);
    setLoadedUrl(null);
    setLiveImageLoaded(false);
    firstLoadedAt.current = null;
    setViewerMs(null);
    setViewerTiming({});
    // A data URL can finish decoding before this effect resets the viewer.
    // Recover that completed load instead of waiting for a live frame to hide
    // the opening screen. A previous endpoint's image cannot satisfy it.
    const loaded = image.current;
    if (initial.current.data !== undefined && loaded?.complete && loaded.naturalWidth > 0
      && loaded.getAttribute("src") === `data:image/jpeg;base64,${initial.current.data}`) {
      recordLoadedImage(false);
    }
    const mountedAt = performance.now();
    let firstFrameReported = false;
    /* Set while the page did not answer, so the next live is counted as a return and not as a first live. */
    let wasUnresponsive = false;
    /* One server read per drop, not one per reconnect attempt. */
    let dropped = false;
    /* Quiet screens are refreshed without cycling the connection. The first
       few refreshes show the pattern; losses and setup failures are always sent. */
    const sent = new Map<string, number>();
    const metric = (phase: Parameters<typeof browserViewerMetric>[1], extra: Parameters<typeof browserViewerMetric>[3] = {}) => {
      const { sessionId: chat, traceId: trace } = telemetry.current;
      const count = (sent.get(phase) ?? 0) + 1;
      sent.set(phase, count);
      if (count > VIEWER_METRIC_REPEATS && phase !== "lost" && phase !== "setup_failed") return;
      if (chat !== undefined) browserViewerMetric(chat, phase, mountedAt, { ...(trace === undefined ? {} : { browser_trace_id: trace }), ...extra });
    };
    const screen = openBrowserScreen(controlUrl, {
      onTarget: (targetId) => {
        if (disposed || sessionId === undefined) return;
        try { window.sessionStorage.setItem(`puffle:browser-target:${sessionId}`, targetId); } catch {}
      },
      onFrame: (next) => {
        if (disposed) return;
        frameRef.current = next;
        visibleFrame.current?.(next);
        setFrame(next);
      },
      onStatus: (status) => {
        if (disposed) return;
        if (status === "background") controlWanted.current = false;
        else if ((status === "connecting" || status === "reconnecting") && controlWanted.current) session.current?.takeControl();
        if (status === "reconnecting" && !dropped) onDroppedRef.current?.();
        dropped = status === "reconnecting" || (dropped && status === "connecting");
        setStatus(status);
        onBackgroundRef.current?.(status === "background");
        if (status === "live") metric(wasUnresponsive ? "recovered" : "live");
        if (status === "background") metric("background");
        if (status === "unresponsive") metric("unresponsive");
        // The wait for the chat's next page keeps the flag. Any other status ends it.
        wasUnresponsive = status === "unresponsive" || (wasUnresponsive && status === "connecting");
      },
      onStartupTiming: (timing) => {
        if (disposed) return;
        setViewerTiming(timing);
        if (timing.firstFrameMs !== undefined && !firstFrameReported) {
          firstFrameReported = true;
          metric("first_frame", { socket_open_ms: timing.socketOpenMs, targets_found_ms: timing.targetsFoundMs,
            attached_ms: timing.attachedMs, first_frame_ms: timing.firstFrameMs });
        }
      },
      onDiagnostic: (diagnostic) => {
        if (disposed) return;
        if (diagnostic.kind === "socket_closed") metric("socket_closed", { attempt: diagnostic.attempt, close_code: diagnostic.code, close_clean: diagnostic.clean });
        else if (diagnostic.kind === "setup_failed") metric("setup_failed", { attempt: diagnostic.attempt, error: diagnostic.error });
        else metric(diagnostic.kind, { attempt: diagnostic.attempt });
      }
    }, {
      initialTarget: (() => {
        if (sessionId === undefined) return undefined;
        try { return window.sessionStorage.getItem(`puffle:browser-target:${sessionId}`) ?? undefined; } catch { return undefined; }
      })(),
      ...(scopeRef.current === undefined ? {} : {
        scope: (targetIds: readonly string[], signal?: AbortSignal, popupCandidates?: readonly string[]) => scopeRef.current!(targetIds, signal, popupCandidates)
      })
    });
    session.current = screen;
    return () => {
      disposed = true;
      session.current = null;
      if (moveTimer.current !== null) clearTimeout(moveTimer.current);
      if (resizeTimer.current !== null) clearTimeout(resizeTimer.current);
      screen.disconnect();
    };
  }, [controlUrl, sessionId]);

  /* Keys reach the stage only while it is focused, so it takes focus when the
     person takes control, not when an already controlled viewer remounts.
     While the take-control
     veil is up the stage is out of the tab order and swallows input: nothing
     may reach the remote page that its person has not asked to drive. */
  const inputBlockedRef = useRef(inputBlocked);
  inputBlockedRef.current = inputBlocked;
  /* Input the person actually sends, reported so the pane can tell watching
     apart from driving. */
  const inputRef = useRef(onInput);
  inputRef.current = onInput;
  const used = () => inputRef.current?.();
  const driving = interactive && !veiled;
  const previouslyDriving = useRef(driving);
  useEffect(() => {
    // A recovery may restore control while the person has moved to the composer.
    // Keep their typing focus there. A grant the person makes still takes focus.
    const typingElsewhere = document.activeElement?.matches("input, textarea, [contenteditable='true']")
      && !stage.current?.contains(document.activeElement);
    if (driving && !previouslyDriving.current && !(restoredGrant.current && typingElsewhere)) stage.current?.focus();
    if (driving !== previouslyDriving.current) restoredGrant.current = false;
    previouslyDriving.current = driving;
  }, [driving]);
  useEffect(() => {
    controlWanted.current = interactive;
    if (interactive) session.current?.takeControl();
  }, [interactive, controlUrl]);

  /* The frame's drawn size follows the stage; a new size asks for new frames. */
  useEffect(() => {
    const element = stage.current;
    if (element === null) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        session.current?.resize(rect.width, rect.height, window.devicePixelRatio || 1);
      }
    };
    measure();
    const observer = new ResizeObserver(() => {
      if (resizeTimer.current !== null) clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(measure, RESIZE_SETTLE_MS);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /* A released pointer outside the stage still has to end the drag it
     started, the way the window mouseup does for a real screen. */
  useEffect(() => {
    const released = (event: MouseEvent) => {
      if (inputBlockedRef.current) {
        dragging.current = false;
        return;
      }
      if (!dragging.current) return;
      dragging.current = false;
      const point = edgeAt(event.clientX, event.clientY);
      used();
      session.current?.mouse({
        type: "mouseReleased",
        x: point?.x ?? 0,
        y: point?.y ?? 0,
        button: mouseButton(event.button),
        buttons: event.buttons,
        clickCount: event.detail || 1,
        deltaX: 0,
        deltaY: 0,
        modifiers: modifiersOf(event)
      });
    };
    window.addEventListener("mouseup", released);
    return () => window.removeEventListener("mouseup", released);
  }, []);

  /* The wheel listener is attached natively: a React wheel handler cannot
     preventDefault, and the pane must not scroll while the page does. */
  useEffect(() => {
    const element = stage.current;
    if (element === null) return;
    const wheeled = (event: WheelEvent) => {
      event.preventDefault();
      if (inputBlockedRef.current) return;
      const point = pointAt(event.clientX, event.clientY);
      if (point === null) return;
      used();
      session.current?.mouse({
        type: "mouseWheel",
        x: point.x,
        y: point.y,
        button: "none",
        buttons: event.buttons,
        clickCount: 0,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        modifiers: modifiersOf(event)
      });
    };
    element.addEventListener("wheel", wheeled, { passive: false });
    return () => element.removeEventListener("wheel", wheeled);
  }, []);

  /* The image box inside the stage: object-contain letterboxes the frame, so
     the drawn content is the largest frame-sized rect centered in the stage. */
  const imageBox = () => {
    const element = image.current;
    const current = frameRef.current;
    if (element === null || current === null) return null;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const aspect = current.metadata.deviceWidth / Math.max(1, current.metadata.deviceHeight);
    let width = rect.width;
    let height = rect.height;
    let x = 0;
    let y = 0;
    if (aspect > rect.width / rect.height) {
      height = rect.width / aspect;
      y = (rect.height - height) / 2;
    } else {
      width = rect.height * aspect;
      x = (rect.width - width) / 2;
    }
    return { left: rect.left + x, top: rect.top + y, width, height };
  };

  /** Maps a client point onto the drawn page, or null off the frame. */
  const pointAt = (clientX: number, clientY: number) => {
    const box = imageBox();
    const metadata = frameRef.current?.metadata;
    if (box === null || metadata === undefined) return null;
    if (clientX < box.left || clientX > box.left + box.width || clientY < box.top || clientY > box.top + box.height) return null;
    const scale = metadata.pageScaleFactor || 1;
    const pageWidth = metadata.deviceWidth / scale;
    const pageHeight = metadata.deviceHeight / scale;
    return {
      x: Math.max(0, Math.min(pageWidth, Math.round((clientX - box.left) * pageWidth / box.width))),
      y: Math.max(0, Math.min(pageHeight, Math.round((clientY - box.top) * pageHeight / box.height)))
    };
  };

  /* Maps a client point onto the drawn page, clamped to its nearest edge:
     what a drag release owes the remote when the pointer leaves the frame. */
  const edgeAt = (clientX: number, clientY: number) => {
    const box = imageBox();
    const metadata = frameRef.current?.metadata;
    if (box === null || metadata === undefined) return null;
    const scale = metadata.pageScaleFactor || 1;
    const pageWidth = metadata.deviceWidth / scale;
    const pageHeight = metadata.deviceHeight / scale;
    const x = Math.max(box.left, Math.min(box.left + box.width, clientX));
    const y = Math.max(box.top, Math.min(box.top + box.height, clientY));
    return {
      x: Math.max(0, Math.min(pageWidth, Math.round((x - box.left) * pageWidth / box.width))),
      y: Math.max(0, Math.min(pageHeight, Math.round((y - box.top) * pageHeight / box.height)))
    };
  };

  const flushMove = () => {
    moveTimer.current = null;
    const latest = move.current;
    move.current = null;
    if (latest === null) return;
    session.current?.mouse({
      type: "mouseMoved",
      x: latest.x,
      y: latest.y,
      button: "none",
      buttons: latest.buttons,
      clickCount: 0,
      deltaX: 0,
      deltaY: 0,
      modifiers: latest.modifiers
    });
  };

  return (
    <>
    <div
      aria-label="Remote browser screen"
      aria-description={background ? "Browser in background. Take control to bring it forward." : undefined}
      aria-busy={!liveImageLoaded && !background}
      data-background={background}
      className="computer-screen browser-screen browser-live"
      ref={stage}
      role="application"
      tabIndex={inputBlocked ? -1 : 0}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={(event) => {
        composing.current = false;
        if (inputBlocked) return;
        /* The composed result lands as text; the raw keys under it were never sent. */
        used();
        session.current?.insertText(event.data);
      }}
      onContextMenu={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (inputBlocked) return;
        event.preventDefault();
        used();
        if (composing.current || event.nativeEvent.isComposing) return;
        /* Paste is text, not a key event: the clipboard is read here because
           the remote page cannot see this machine's clipboard. */
        if ((event.ctrlKey || event.metaKey) && (event.key === "v" || event.key === "V")) {
          void navigator.clipboard.readText().then((text) => {
            if (text !== "") session.current?.insertText(text);
          }).catch(() => undefined);
          return;
        }
        session.current?.keyDown({
          key: event.key,
          code: event.code,
          windowsVirtualKeyCode: event.keyCode,
          modifiers: modifiersOf(event),
          autoRepeat: event.repeat,
          text: textOf(event),
          unmodifiedText: textOf(event)
        });
      }}
      onKeyUp={(event) => {
        if (inputBlocked) return;
        event.preventDefault();
        used();
        if (composing.current || event.nativeEvent.isComposing) return;
        session.current?.keyUp({
          key: event.key,
          code: event.code,
          windowsVirtualKeyCode: event.keyCode,
          modifiers: modifiersOf(event),
          autoRepeat: false
        });
      }}
      onMouseDown={(event) => {
        if (inputBlocked) return;
        dragging.current = true;
        used();
        event.currentTarget.focus();
        event.preventDefault();
        const point = pointAt(event.clientX, event.clientY);
        if (point === null) return;
        session.current?.mouse({
          type: "mousePressed",
          x: point.x,
          y: point.y,
          button: mouseButton(event.button),
          buttons: event.buttons,
          clickCount: event.detail || 1,
          deltaX: 0,
          deltaY: 0,
          modifiers: modifiersOf(event)
        });
      }}
      onMouseMove={(event) => {
        if (inputBlocked) return;
        used();
        const point = pointAt(event.clientX, event.clientY);
        if (point === null) return;
        move.current = { x: point.x, y: point.y, buttons: event.buttons, modifiers: modifiersOf(event) };
        if (moveTimer.current === null) moveTimer.current = setTimeout(flushMove, POINTER_MOVE_MS);
      }}
      onMouseUp={(event) => {
        if (inputBlocked) return;
        /* A drag that ends over the letterbox still owes the remote a release
           at the nearest frame edge; swallowing it leaves the button held
           down there. */
        dragging.current = false;
        used();
        const point = edgeAt(event.clientX, event.clientY);
        session.current?.mouse({
          type: "mouseReleased",
          x: point?.x ?? 0,
          y: point?.y ?? 0,
          button: mouseButton(event.button),
          buttons: event.buttons,
          clickCount: event.detail || 1,
          deltaX: 0,
          deltaY: 0,
          modifiers: modifiersOf(event)
        });
      }}
    >
      {(frame !== null || initial.current.data !== undefined) && (
        <img
          alt=""
          className="browser-live-frame"
          draggable={false}
          ref={image}
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth > 0) {
              recordLoadedImage(frame !== null);
            }
          }}
          src={`data:image/jpeg;base64,${frame?.data ?? initial.current.data}`}
        />
      )}
      {!liveImageLoaded && !background && <BrowserSkeleton />}
    </div>
    {noticeTarget && (unresponsive || accessUnavailable) && recovery?.state !== "needed" && !recoveryError && createPortal(
      <div className="browser-chat-update" role="status" aria-label={accessUnavailable ? "Browser access unavailable" : "Browser page not responding"}>
        <span>{retrying ? `Checking the page (${checkingSeconds}s)` : accessUnavailable ? "We cannot confirm access to this page yet" : "This page is not responding"}</span>
        <button className="computer-empty-action" disabled={retrying || restoring || restoreFailed} onClick={() => onLostRef.current()} type="button">{accessUnavailable ? "Retry connection" : "Recover page"}</button>
        {retrying && !restarting && onStopRecovery && <button className="computer-empty-quiet" onClick={onStopRecovery} type="button">Stop checking</button>}
      </div>, noticeTarget
    )}
    {noticeTarget && !background && !unresponsive && !accessUnavailable && status !== "lost" && !recoveryError && recovery?.state !== "needed" && (restoring || ((!live || !liveImageLoaded) && initial.current.data !== undefined)) && loadedUrl === controlUrl && createPortal(
      <span className="browser-chat-update" role="status">{restoreFailed ? "Saved website access could not be restored" : restoring ? "Restoring saved website access" : "Connecting controls"}</span>, noticeTarget
    )}
    {noticeTarget && !background && !unresponsive && !accessUnavailable && status !== "lost" && !recoveryError && recovery?.state !== "needed" && loadedUrl !== controlUrl && createPortal(
      <p className="browser-chat-update" role="status" aria-label="Opening browser">Opening browser</p>, noticeTarget
    )}
    {noticeTarget && status === "lost" && recovery?.state !== "needed" && !recoveryError && createPortal(
      <div className="browser-chat-update" role="status" aria-label="Browser connection unavailable">
        <div className="computer-empty-card">
          {(retrying || automaticRecovery) && <PuffleLoading decorative size="sm" />}
          <p className="computer-note">{retrying ? `Checking the browser (${checkingSeconds}s)` : automaticRecovery ? "Reconnecting to the browser" : "Could not reconnect to the browser."}</p>
          {retrying && !restarting && onStopRecovery && <button className="computer-empty-quiet" onClick={onStopRecovery} type="button">Stop checking</button>}
          {!retrying && (
            <div className="computer-empty-actions">
              <button className="computer-empty-action" onClick={() => onLostRef.current()} type="button">Retry browser</button>
            </div>
          )}
        </div>
      </div>, noticeTarget
    )}
    {noticeTarget && (recovery !== undefined || recoveryError !== undefined) && createPortal(
      <section className="browser-recovery-card" role="region" aria-label="Browser recovery" aria-live="polite">
        <p>{recoveryError ?? (recovery?.state === "needed"
          ? recovery.scope === "browser" ? "Restarting the shared browser automatically. Tabs in all of your chats will close and unsaved changes will be lost."
            : "Restarting this page automatically. Unsaved changes in this chat's affected tabs will be lost. Other chats keep their tabs."
          : recovery?.scope === "browser" ? "The shared browser restarted. Unsaved page changes in all attached chats were lost."
            : "The page restarted. Its unsaved changes were lost. Other chats were left alone.")}</p>
        {recovery?.page && <p className="browser-recovery-page">Previous page: {recovery.page}</p>}
        {recovery?.state === "restarted" && <p>{recovery.restored ? "The previous address reopened automatically. " : ""}Puffle can continue after a fresh page check. Earlier submissions were not repeated. Take control to type if you were only watching.</p>}
        <div className="computer-empty-actions">
          {recoveryError && <button className="computer-empty-action" onClick={() => onLostRef.current()} type="button">Try again</button>}
          {retrying ? <span role="status">{restarting ? "Restarting" : "Checking"} ({checkingSeconds}s)</span>
            : recovery?.state !== "needed" && onDismissRecovery && <button className="computer-empty-quiet" onClick={onDismissRecovery} type="button">Dismiss</button>}
        </div>
      </section>, noticeTarget
    )}
    {noticeTarget && startupTiming !== undefined && viewerMs !== null && startupTiming.requestMs !== undefined && createPortal(
      <details className="browser-chat-update"><summary>Browser timing details</summary>
      <output aria-label="Browser startup timings">
        <strong>Browser startup timings</strong>
        <table><tbody>
          {[
            ["Access and billing", startupTiming.stages.access ?? 0],
            ["Browser lookup", startupTiming.stages.lookup ?? 0],
            ["Profile setup", startupTiming.stages.profile ?? 0],
            ["Cloud browser creation", startupTiming.stages.provider ?? 0],
            ...(startupTiming.stages.home_image !== undefined
              ? [["Start page and first image", startupTiming.stages.home_image]]
              : [["Start page setup", startupTiming.stages.home ?? 0], ["First image capture", startupTiming.stages.image ?? 0]]),
            ["Saved login restore", startupTiming.stages.cookies ?? 0],
            ["Other server work", startupTiming.stages.server_other ?? 0],
            ["HTTP and client token wait", Math.max(0, startupTiming.requestMs - (startupTiming.stages.server_total ?? 0))],
            ["Viewer to first image", viewerMs],
            ["Total", startupTiming.requestMs + viewerMs]
          ].map(([label, ms]) => <tr key={label}><th scope="row" style={{ textAlign: "left", paddingRight: 12 }}>{label}</th><td>{Number(ms).toFixed(0)} ms</td></tr>)}
        </tbody></table>
        {startupTiming.access !== undefined && <details>
          <summary>Access and billing breakdown</summary>
          <table><tbody>{[
            ["Verified caller and tenant scope", startupTiming.access.authMs],
            ["Chat permission", startupTiming.access.permissionMs],
            ["Computer owner", startupTiming.access.ownerMs],
            ["Initial computer admission", startupTiming.access.admissionMs],
            ["Compute admission and billing", startupTiming.access.billingMs]
          ].map(([label, ms]) => <tr key={label}><th scope="row" style={{ textAlign: "left", paddingRight: 12 }}>{label}</th><td>{typeof ms === "number" ? `${ms.toFixed(0)} ms` : "Pending"}</td></tr>)}
          </tbody></table>
        </details>}
        {startupTiming.scope !== undefined && <details>
          <summary>Caller verification and tenant setup</summary>
          <table><tbody>{[
            ["Clerk session verification", startupTiming.scope.session],
            ["Organization mapping", startupTiming.scope.mapping],
            ["Tenant database and memory setup", startupTiming.scope.tenant]
          ].map(([label, ms]) => <tr key={label}><th scope="row" style={{ textAlign: "left", paddingRight: 12 }}>{label}</th><td>{typeof ms === "number" ? `${ms.toFixed(0)} ms` : "Pending"}</td></tr>)}
          </tbody></table>
        </details>}
        <details>
          <summary>Viewer milestones (time since viewer opened)</summary>
          <table><tbody>
            {[
              ["Connection open", viewerTiming.socketOpenMs],
              ["Tabs found", viewerTiming.targetsFoundMs],
              ["Page attached", viewerTiming.attachedMs],
              ["First frame received", viewerTiming.firstFrameMs]
            ].map(([label, ms]) => <tr key={label}><th scope="row" style={{ textAlign: "left", paddingRight: 12 }}>{label}</th><td>{typeof ms === "number" ? `${ms.toFixed(0)} ms` : "Pending"}</td></tr>)}
          </tbody></table>
        </details>
        {startupTiming.image !== undefined && <details>
          <summary>Launch image capture: {startupTiming.image.outcome ?? "unavailable"}</summary>
          <table><tbody>{[
            ["Connection open", startupTiming.image.socketOpenMs],
            ["Tabs found", startupTiming.image.targetsFoundMs],
            ["Page attached", startupTiming.image.attachedMs],
            ["Stream started", startupTiming.image.streamStartedMs],
            ["Frame received", startupTiming.image.frameMs]
          ].map(([label, ms]) => <tr key={label}><th scope="row" style={{ textAlign: "left", paddingRight: 12 }}>{label}</th><td>{typeof ms === "number" ? `${ms.toFixed(0)} ms` : "Pending"}</td></tr>)}</tbody></table>
        </details>}
      </output></details>, noticeTarget
    )}
    </>
  );
}
