"use client";

import { useEffect, useRef, useState } from "react";
import { PuffleLoading } from "@/components/puffle-loading";
import type RFB from "@novnc/novnc";
import { computerStartupMetric, observeComputerFirstFrame, type ComputerStartupMetric } from "@/lib/computer-startup-performance";

/**
 * The session computer's live screen, drawn by noVNC's own client inside the
 * console page rather than by the viewer page the machine serves.
 *
 * The machine's viewer page is stock noVNC, which keeps the desktop's clipboard
 * in a textbox of its own and never touches the person's. Owning the client
 * makes the two clipboards one: text copied on the desktop lands on the
 * person's clipboard, and text the person copied is on the desktop by the time
 * they paste there. Everything else the viewer page did (scaling the screen to
 * the pane, mouse and keyboard) noVNC's client does the same way here.
 *
 * noVNC touches the browser's globals as it loads, so it is imported once a
 * screen is mounted rather than with the module.
 *
 * Until noVNC has finished its handshake the screen is empty, so
 * the pane's own waiting mark stands over it and says the desktop is opening.
 */
export interface ComputerScreenProps {
  /** The signed base url of the machine's viewer; its websocket is at `/websockify`. */
  url: string;
  sessionId?: string;
  startupTraceId?: string;
  requestStartedAt?: number;
  /** Told when the connection drops, so the pane can read the machine's state. */
  onDisconnect?: (clean: boolean) => void;
}

const XK_V = 0x76;
const XK_CONTROL_L = 0xffe3;
const XK_SUPER_L = 0xffeb;
const ACTED_RECENTLY_MS = 2_000;

export function ComputerScreen({ url, onDisconnect, sessionId, startupTraceId, requestStartedAt }: ComputerScreenProps) {
  const target = useRef<HTMLDivElement>(null);
  const disconnected = useRef(onDisconnect);
  disconnected.current = onDisconnect;
  /* The url the viewer has finished connecting to. A new url is a new
     connection, so the screen reads as opening again until it answers. */
  const [connectedUrl, setConnectedUrl] = useState<string | null>(null);

  useEffect(() => {
    const screen = target.current;
    if (screen === null) return;
    let unmounted = false;
    let teardown: (() => void) | null = null;
    const started = performance.now();
    const metric = sessionId && startupTraceId ? (phase: ComputerStartupMetric["phase"]) =>
      computerStartupMetric(sessionId, startupTraceId, phase, started, { request_started_at_ms: requestStartedAt }) : undefined;
    const connected = () => {
      metric?.("connected");
      if (!unmounted) setConnectedUrl(url);
    };
    void import("@novnc/novnc").then(
      ({ default: RFBClient }) => {
        if (!unmounted) {
          metric?.("viewer_import");
          teardown = connect(screen, url, RFBClient, disconnected, connected, metric);
        }
      },
      () => {
        if (!unmounted) {
          metric?.("viewer_import_failed");
          disconnected.current?.(false);
        }
      }
    );
    return () => {
      unmounted = true;
      teardown?.();
    };
  }, [url, sessionId, startupTraceId, requestStartedAt]);

  return (
    <>
      <div aria-label="Computer screen" className="computer-screen" data-url={url} ref={target} role="application" />
      {connectedUrl !== url && (
        <div className="computer-empty computer-opening" role="status" aria-label="Opening the desktop">
          <div className="computer-empty-card">
            <PuffleLoading decorative size="sm" />
            <p className="computer-note">Opening the desktop.</p>
          </div>
        </div>
      )}
    </>
  );
}

function connect(
  screen: HTMLDivElement,
  url: string,
  RFBClient: typeof RFB,
  disconnected: { current: ComputerScreenProps["onDisconnect"] },
  onConnected: () => void,
  metric?: (phase: ComputerStartupMetric["phase"]) => void
): () => void {
  {
    const socket = new URL(url);
    socket.protocol = socket.protocol === "http:" ? "ws:" : "wss:";
    socket.pathname = `${socket.pathname.replace(/\/$/, "")}/websockify`;
    const rfb = new RFBClient(screen, socket.toString());
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    rfb.showDotCursor = false;
    rfb.background = "transparent";
    const stopObserving = metric ? observeComputerFirstFrame(rfb, screen, () => metric("first_frame")) : undefined;
    if (metric && !stopObserving) metric("observer_unavailable");

    /* Whether the person is using the desktop. The agent copies too, and its
       clipboard only becomes the person's once they click into the screen. */
    let engaged = false;
    let actedAt = -Infinity;
    let pending: string | null = null;
    const take = (text: string) => {
      pending = null;
      void navigator.clipboard.writeText(text).catch(() => {
        pending = text;
      });
    };
    const give = async (): Promise<boolean> => {
      try {
        const text = await navigator.clipboard.readText();
        rfb.clipboardPasteFrom(text);
        return true;
      } catch {
        // the person said no, or the browser has nothing to read
        return false;
      }
    };

    /* The desktop's clipboard arrives a beat after the person's Ctrl+C, often
       after they have already clicked into the chat to paste it, so a copy
       that follows their own keystroke or click in the screen is theirs too. */
    const onClipboard = (event: CustomEvent<{ text: string }>) => {
      if (engaged || performance.now() - actedAt < ACTED_RECENTLY_MS) take(event.detail.text);
      else pending = event.detail.text;
    };
    const onActed = () => {
      actedAt = performance.now();
    };
    let connected = true;
    const onDisconnected = (event: CustomEvent<{ clean: boolean }>) => {
      connected = false;
      stopObserving?.();
      metric?.("disconnected");
      disconnected.current?.(event.detail.clean);
    };
    rfb.addEventListener("connect", onConnected);
    rfb.addEventListener("clipboard", onClipboard);
    rfb.addEventListener("disconnect", onDisconnected);

    const onFocusIn = () => {
      engaged = true;
      if (pending !== null) take(pending);
      void give();
    };
    const onFocusOut = () => {
      engaged = false;
    };
    /* A paste is the one moment the desktop's clipboard has to be current, and
       reading the person's clipboard is asynchronous, so the keystroke is held
       back until the text is over there and then sent as the desktop's own
       Ctrl+V. On a mac Cmd+V is what the person's hand knows, and the desktop
       is linux, so it is delivered as Ctrl+V too. noVNC listens on the canvas
       inside this element, so stopping the event here, in the capture phase,
       keeps it from sending the V itself; the release is swallowed the same
       way so it never sees half a keystroke. If the person's clipboard cannot
       be read, nothing is pasted rather than whatever the desktop last held. */
    const isPaste = (event: KeyboardEvent) =>
      event.code === "KeyV" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
    const onKeyUp = (event: KeyboardEvent) => {
      if (!isPaste(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      onActed();
      if (!isPaste(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const viaMeta = event.metaKey && !event.ctrlKey;
      void give().then((sent) => {
        if (!sent) return;
        if (viaMeta) {
          rfb.sendKey(XK_SUPER_L, "MetaLeft", false);
          rfb.sendKey(XK_CONTROL_L, "ControlLeft", true);
        }
        rfb.sendKey(XK_V, "KeyV");
        if (viaMeta) rfb.sendKey(XK_CONTROL_L, "ControlLeft", false);
      });
    };
    screen.addEventListener("focusin", onFocusIn);
    screen.addEventListener("focusout", onFocusOut);
    screen.addEventListener("keydown", onKeyDown, true);
    screen.addEventListener("keyup", onKeyUp, true);
    screen.addEventListener("mouseup", onActed, true);

    return () => {
      stopObserving?.();
      screen.removeEventListener("focusin", onFocusIn);
      screen.removeEventListener("focusout", onFocusOut);
      screen.removeEventListener("keydown", onKeyDown, true);
      screen.removeEventListener("keyup", onKeyUp, true);
      screen.removeEventListener("mouseup", onActed, true);
      rfb.removeEventListener("connect", onConnected);
      rfb.removeEventListener("clipboard", onClipboard);
      rfb.removeEventListener("disconnect", onDisconnected);
      if (connected) rfb.disconnect();
    };
  }
}
