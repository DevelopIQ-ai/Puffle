"use client";
import { useEffect } from "react";

/**
 * Dev-only: connects the browser to the Reticle bridge (`npx @reticlehq/server`)
 * so an agent can drive this console and read what it actually did — the network
 * calls, the console, the DOM — over Reticle's MCP tools. The import is dynamic
 * and guarded, so nothing from the SDK reaches a production bundle.
 */
export function ReticleDev({ present = true }: { present?: boolean }) {
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    void import("@reticlehq/react").then(({ reticle, install, registerCapabilities }) => {
      install();
      /** Both are published by `withReticle()`: the bridge refuses a connect with no token, and the root keeps source paths repo-relative. */
      const token = process.env.NEXT_PUBLIC_RETICLE_TOKEN;
      const root = process.env.NEXT_PUBLIC_RETICLE_ROOT;
      reticle.connect({
        projectId: "web-ac00607e",
        present,
        overlay: present,
        annotate: present,
        ...(token ? { token } : {}),
        ...(root ? { root } : {})
      });
      /** The console holds its state in eve's own session hooks, so there is no store to register. */
      registerCapabilities({ testids: [], signals: [], stores: [] });
    });
  }, [present]);
  return null;
}
