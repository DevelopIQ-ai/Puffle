"use client";

import * as React from "react";
import { useIdentityAuth } from "@/lib/identity";
import {
  isChunkLoadFailure,
  isStaleDeployment,
  type DeploymentVersion
} from "@/lib/deployment-version";

const LOCAL_COMMIT = process.env.NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT ?? "local";
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const SAFE_RELOAD_RETRY_MS = 15 * 1000;
const IDLE_RELOAD_MS = 90 * 1000;
const CHUNK_RELOAD_KEY = "puffle:chunk-reload-at";
const CHUNK_RELOAD_COOLDOWN_MS = 60 * 1000;
const STALE_RELOAD_KEY = "puffle:stale-reload:";

type SessionToken = (options: { skipCache: boolean }) => Promise<string | null>;

/** Refresh an expired session once, just like other authenticated console reads. */
async function fetchDeploymentVersion(getToken?: SessionToken): Promise<DeploymentVersion | null> {
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getToken?.({ skipCache: attempt > 0 });
      if (getToken && !token) return null;
      const response = await fetch("/api/version", {
        cache: "no-store",
        headers: token ? { authorization: `Bearer ${token}` } : undefined
      });
      if (response.status === 401 && getToken && attempt === 0) continue;
      if (!response.ok) return null;
      return (await response.json()) as DeploymentVersion;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * The reload guards live in sessionStorage; when storage is unavailable this is
 * the last line against a loop — a page that is itself a reload must not
 * trigger another one for the same failure.
 */
function isReloadedNavigation(): boolean {
  const nav = performance.getEntriesByType?.("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return nav?.type === "reload";
}

/**
 * Reloads at most once per server commit. A fresh bundle normally matches the
 * server after reload, so this only matters if a stale page is somehow served
 * again — the guard turns that into staying stale rather than a reload loop.
 */
function reloadOnceForCommit(commit: string): void {
  try {
    const key = `${STALE_RELOAD_KEY}${commit}`;
    if (window.sessionStorage.getItem(key) !== null) return;
    window.sessionStorage.setItem(key, String(Date.now()));
  } catch {
    if (isReloadedNavigation()) return;
  }
  window.location.reload();
}

/** One reload per cooldown, so a broken deploy cannot loop the tab forever. */
function reloadOnceForChunkFailure(): void {
  try {
    const last = Number(window.sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0);
    if (Date.now() - last < CHUNK_RELOAD_COOLDOWN_MS) return;
    window.sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    if (isReloadedNavigation()) return;
  }
  window.location.reload();
}

/**
 * Keeps long-lived tabs from running a stale bundle after a deploy. Polls the
 * deployment version (also on tab focus and visibility return) and reloads the
 * page on a mismatch — immediately while the tab is hidden, or once the user
 * has been idle long enough that a reload cannot interrupt typing — and
 * force-reloads once when a client navigation hits a chunk that no longer
 * exists under the old build.
 */
export function AuthenticatedDeploymentVersionCheck() {
  const { isLoaded, userId, orgId, getToken } = useIdentityAuth();
  return <DeploymentVersionCheck checkVersion={isLoaded && userId !== null && !!orgId} getToken={getToken} />;
}

export function DeploymentVersionCheck({ checkVersion = false, getToken }: { checkVersion?: boolean; getToken?: SessionToken }) {
  const staleCommit = React.useRef<string | null>(null);
  const lastActivityAt = React.useRef(Date.now());

  React.useEffect(() => {
    if (!checkVersion) {
      staleCommit.current = null;
      return;
    }
    const markActivity = () => {
      lastActivityAt.current = Date.now();
    };
    window.addEventListener("keydown", markActivity, true);
    window.addEventListener("pointerdown", markActivity, true);

    const reloadWhenSafe = () => {
      if (staleCommit.current === null) return;
      // Editors mark unsaved work with data-unsaved-changes; a reload would
      // silently discard it, so defer until the draft is saved or cleared.
      if (document.querySelector("[data-unsaved-changes]") !== null) return;
      if (
        document.hidden ||
        Date.now() - lastActivityAt.current >= IDLE_RELOAD_MS
      ) {
        reloadOnceForCommit(staleCommit.current);
      }
    };

    let cancelled = false;
    const check = async () => {
      const remote = await fetchDeploymentVersion(getToken);
      if (!cancelled && isStaleDeployment(LOCAL_COMMIT, remote)) {
        staleCommit.current = remote!.commit;
        reloadWhenSafe();
      }
    };

    void check();
    const poll = window.setInterval(check, POLL_INTERVAL_MS);
    const retry = window.setInterval(reloadWhenSafe, SAFE_RELOAD_RETRY_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void check();
      else reloadWhenSafe();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", check);
    window.addEventListener("blur", reloadWhenSafe);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(retry);
      window.removeEventListener("keydown", markActivity, true);
      window.removeEventListener("pointerdown", markActivity, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", check);
      window.removeEventListener("blur", reloadWhenSafe);
    };
  }, [checkVersion, getToken]);

  React.useEffect(() => {
    const onError = (event: ErrorEvent) => {
      if (isChunkLoadFailure(event.error ?? event.message)) {
        reloadOnceForChunkFailure();
      }
    };
    const onRejection = (event: PromiseRejectionEvent) => {
      if (isChunkLoadFailure(event.reason)) reloadOnceForChunkFailure();
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);

  return null;
}
