/** Minimal crash signal. Stack traces and customer content stay out of this route. */
export function reportBrowserCrash(sessionId?: string): void {
  try {
    void window.fetch("/api/incidents/browser", { method: "POST", credentials: "same-origin", keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "browser_render_failed", occurrenceId: crypto.randomUUID(), ...(sessionId ? { sessionId } : {}) })
    }).catch(() => undefined);
  } catch { /* A broken browser must still render the recovery screen. */ }
}
