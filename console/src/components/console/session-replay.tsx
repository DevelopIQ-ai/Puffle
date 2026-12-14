"use client";

import { useIdentityAuth } from "@/lib/identity";
import { useLayoutEffect, useMemo } from "react";
import { previewSessionToken } from "@/lib/console-api";
import { consoleReplay, type ReplayIdentity } from "@/lib/session-replay";
import { TRANSCRIPT_METRIC_EVENT, type TranscriptMetric } from "@/lib/transcript-performance";
import { CHAT_OPEN_METRIC_EVENT, type ChatOpenMetric } from "@/lib/chat-open-performance";
import { COMPUTER_STARTUP_METRIC_EVENT, type ComputerStartupMetric } from "@/lib/computer-startup-performance";
import { BROWSER_VIEWER_METRIC_EVENT, type BrowserViewerMetric } from "@/lib/browser-viewer-telemetry";

/** Mounted only in the signed-in console, never on auth or public pages. */
export function SessionReplay() {
  const { isLoaded, userId, orgId, getToken } = useIdentityAuth();
  const sessionToken = useMemo(() => previewSessionToken(getToken), [getToken]);
  useLayoutEffect(() => {
    if (!isLoaded || !userId || !orgId) {
      consoleReplay.stop();
      return;
    }
    const abort = new AbortController();
    const identity = async () => {
      const token = await sessionToken();
      if (!token || abort.signal.aborted) return undefined;
      const response = await fetch("/api/telemetry/replay", {
        headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: abort.signal
      });
      if (!response.ok) return undefined;
      const config = await response.json() as ReplayIdentity | { enabled: false };
      return config.enabled && config.userId === userId && config.clerkOrgId === orgId ? config : undefined;
    };
    void consoleReplay.start(identity());
    // Clear this page's isolated consent marker when it leaves; reverify the
    // identity before restarting a page restored from the back/forward cache.
    const hide = () => consoleReplay.stopAfterPagehide();
    const show = (event: PageTransitionEvent) => { if (event.persisted) void consoleReplay.start(identity()); };
    const metric = (event: Event) =>
      consoleReplay.captureTranscriptMetric((event as CustomEvent<TranscriptMetric>).detail);
    const chatOpenMetric = (event: Event) =>
      consoleReplay.captureChatOpenMetric((event as CustomEvent<ChatOpenMetric>).detail);
    const computerStartupMetric = (event: Event) =>
      consoleReplay.captureComputerStartupMetric((event as CustomEvent<ComputerStartupMetric>).detail);
    const browserViewerMetric = (event: Event) =>
      consoleReplay.captureBrowserViewerMetric((event as CustomEvent<BrowserViewerMetric>).detail);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    window.addEventListener(TRANSCRIPT_METRIC_EVENT, metric);
    window.addEventListener(CHAT_OPEN_METRIC_EVENT, chatOpenMetric);
    window.addEventListener(COMPUTER_STARTUP_METRIC_EVENT, computerStartupMetric);
    window.addEventListener(BROWSER_VIEWER_METRIC_EVENT, browserViewerMetric);
    return () => {
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      window.removeEventListener(TRANSCRIPT_METRIC_EVENT, metric);
      window.removeEventListener(CHAT_OPEN_METRIC_EVENT, chatOpenMetric);
      window.removeEventListener(COMPUTER_STARTUP_METRIC_EVENT, computerStartupMetric);
      window.removeEventListener(BROWSER_VIEWER_METRIC_EVENT, browserViewerMetric);
      abort.abort();
      consoleReplay.stop();
    };
  }, [isLoaded, userId, orgId, sessionToken]);
  return null;
}
