"use client";

import { PuffleMark } from "@/components/puffle-mark";
import { PuffleLoading, PuffleLoadingScreen } from "@/components/puffle-loading";
import { useIdentityAuth, useIdentitySignOut } from "@/lib/identity";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReloadIcon } from "@/components/ui/icons";
import { Spinner } from "@/components/ui/spinner";
import { getExecutorSetupState } from "@/lib/console-api";

type WorkspaceSetupState = "checking" | "setting_up" | "complete";
const EXECUTOR_READY_POLL_MS = 5_000;
const EXECUTOR_SETUP_DELAYED_MS = 60_000;

export interface WorkspaceSetupViewProps {
  setupFailed?: boolean;
  setupDelayed?: boolean;
  connectionError?: string | null;
  continuing?: boolean;
  retrying?: boolean;
  onRetry: () => void;
  onContinue: () => void;
  onSignOut: () => void;
}

const SETUP_TEXT_LINK_CLASS = "text-body !text-[#71717A] dark:!text-[color:var(--puffle-text-muted)] hover:!text-[#3F3F3F] dark:hover:!text-[color:var(--puffle-text)] transition-colors cursor-pointer bg-transparent border-none p-0 select-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";
const SETUP_PRIMARY_BUTTON_CLASS = "inline-flex items-center gap-2 rounded-[8px] !bg-puffle-fill hover:!bg-puffle-fill/90 active:!bg-puffle-fill/80 !text-puffle-on-fill px-4 py-2.5 text-action shadow-sm hover:shadow-md active:scale-[0.99] transition-all disabled:opacity-50 cursor-pointer border-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";

function workspaceSetupSubline(setupFailed: boolean, setupDelayed: boolean): string {
  if (setupFailed) return "We couldn’t start your secure connection service. Try again, or continue to the console.";
  if (setupDelayed) return "This is taking longer than usual. We’re still checking, or you can continue to the console.";
  return "We’re starting your secure connection service. This usually takes less than a minute.";
}

export function WorkspaceSetupView({
  setupFailed = false,
  setupDelayed = false,
  connectionError = null,
  continuing = false,
  retrying = false,
  onRetry,
  onContinue,
  onSignOut
}: WorkspaceSetupViewProps) {
  const subline = workspaceSetupSubline(setupFailed, setupDelayed);
  return (
    <main className="min-h-screen w-full bg-background flex items-center justify-center relative font-sans px-6 sm:px-12 py-12 sm:py-16">
      {/* Top-left: Back to login link */}
      <button
        className="absolute top-6 left-6 sm:top-8 sm:left-12 z-10 inline-flex items-center gap-1.5 text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] hover:text-[#3F3F3F] dark:hover:text-[color:var(--puffle-text)] transition-colors cursor-pointer bg-transparent border-none p-0 select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
        onClick={onSignOut}
        type="button"
      >
        <span aria-hidden="true" className="text-body">←</span>
        <span>Login</span>
      </button>

      <section aria-labelledby="workspace-setup-title" className="max-w-[460px] w-full flex flex-col items-center text-center">
        {/* Puffle mark */}
        {setupFailed ? (
          <div className="flex justify-center mb-5 sm:mb-6">
            <div className="size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2.5 shadow-2xs">
              <PuffleMark aria-hidden="true" className="size-6 object-contain" />
            </div>
          </div>
        ) : (
          <PuffleLoading decorative className="mb-3 sm:mb-4" size="lg" />
        )}

        <h1
          className="text-display text-[#3F3F3F] dark:text-[color:var(--puffle-text)] text-center flex items-center justify-center min-h-[2.3em] sm:min-h-0"
          id="workspace-setup-title"
        >
          {setupFailed ? "Setup needs help" : "Setting things up for you"}
        </h1>
        <p
          className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-2.5 text-center max-w-[400px] min-h-[4.5rem] sm:min-h-[3rem]"
          role="status"
        >
          {subline}
        </p>

        {/* Actions: a fixed-height row, so swapping the spinner for buttons never moves the page */}
        <div className="mt-7 sm:mt-8 flex items-center justify-center gap-x-5 h-10">
          {setupFailed ? (
            <>
              <button
                aria-busy={continuing}
                className={`${SETUP_TEXT_LINK_CLASS} relative inline-flex items-center`}
                disabled={continuing || retrying}
                onClick={onContinue}
                type="button"
              >
                {/* Sits outside the label so it never changes the button's width */}
                {continuing ? (
                  <Spinner aria-hidden="true" className="absolute right-full mr-2 size-3.5 motion-reduce:animate-none" />
                ) : null}
                <span>Continue to console</span>
              </button>
              <button
                aria-busy={retrying}
                className={SETUP_PRIMARY_BUTTON_CLASS}
                disabled={retrying || continuing}
                onClick={onRetry}
                type="button"
              >
                {retrying ? (
                  <Spinner aria-hidden="true" className="size-4 shrink-0 motion-reduce:animate-none" />
                ) : (
                  <ReloadIcon aria-hidden="true" className="size-4 shrink-0" />
                )}
                <span>Try again</span>
              </button>
            </>
          ) : setupDelayed ? (
            <button aria-busy={continuing} className={SETUP_PRIMARY_BUTTON_CLASS} disabled={continuing} onClick={onContinue} type="button">
              {/* Setup is still being checked in the background */}
              <Spinner aria-hidden="true" className="size-3.5 shrink-0 motion-reduce:animate-none" />
              <span>Continue to console</span>
            </button>
          ) : null}
        </div>

        {/* Reserved for up to two lines of error, shown or not */}
        <div className="pt-2.5 min-h-[2.625rem]">
          {connectionError !== null ? (
            <p className="text-caption text-destructive text-center" role="alert">
              {connectionError}
            </p>
          ) : null}
        </div>

        {/* Always takes its space; hidden while setup is simply starting */}
        <p
          aria-hidden={!(setupFailed || setupDelayed)}
          className={`mt-4 text-body text-[#A1A1AA] dark:text-[color:var(--puffle-text-muted)] ${setupFailed || setupDelayed ? "" : "invisible"}`}
        >
          Need a hand?{" "}
          <a
            className="underline underline-offset-2 text-[#71717A] dark:text-[color:var(--puffle-text-muted)] hover:text-[#3F3F3F] dark:hover:text-[color:var(--puffle-text)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
            href="/docs/support"
            rel="noopener noreferrer"
            target="_blank"
          >
            Contact support
          </a>
        </p>
      </section>
    </main>
  );
}

interface WorkspaceSetupGateProps {
  children: ReactNode;
  complete: boolean;
  onComplete: () => Promise<void>;
}

/**
 * Waits for the workspace's executor before opening the console. A ready
 * executor completes the step on its own; a slow or failed one offers a way
 * on to the console instead of holding the person on a loading screen.
 */
export function WorkspaceSetupGate({ children, complete, onComplete }: WorkspaceSetupGateProps) {
  const { isLoaded, orgId } = useIdentityAuth();
  const signOut = useIdentitySignOut();
  const [state, setState] = useState<WorkspaceSetupState>("checking");
  const [setupDelayed, setSetupDelayed] = useState(false);
  const [setupFailed, setSetupFailed] = useState(false);
  const [completingSetup, setCompletingSetup] = useState(false);
  const [retryingSetup, setRetryingSetup] = useState(false);
  const [completionError, setCompletionError] = useState<string | null>(null);
  const workspaceKey = isLoaded && orgId ? orgId : null;
  // Async handlers compare against the latest workspace, not the one captured
  // by the render that started them, so a workspace switch mid-request drops
  // the stale result instead of applying it to the new workspace. The key is
  // cleared on unmount too, since a switch can unmount this gate.
  const currentWorkspace = useRef(workspaceKey);
  useLayoutEffect(() => {
    currentWorkspace.current = workspaceKey;
    return () => {
      currentWorkspace.current = null;
    };
  }, [workspaceKey]);

  const persistCompletion = useCallback(async (isActive: () => boolean = () => true) => {
    if (!isActive()) return false;
    setCompletionError(null);
    try {
      await onComplete();
      if (isActive()) setState("complete");
      return true;
    } catch {
      if (isActive()) {
        setState("setting_up");
        setCompletionError("We couldn’t save your onboarding progress. Try again.");
      }
      return false;
    }
  }, [onComplete]);

  useEffect(() => {
    if (workspaceKey === null) return;
    let active = true;
    if (complete) {
      setState("complete");
      return () => {
        active = false;
      };
    }
    setSetupDelayed(false);
    setSetupFailed(false);
    setCompletionError(null);
    setState("checking");
    void getExecutorSetupState()
      .then(async (setup) => {
        if (!active) return;
        if (setup.status === "ready") {
          await persistCompletion(() => active);
          return;
        }
        setSetupFailed(setup.status === "failed");
        setState("setting_up");
      })
      .catch(() => {
        if (active) setState("setting_up");
      });
    return () => {
      active = false;
    };
  }, [complete, persistCompletion, workspaceKey]);

  useEffect(() => {
    // A failed setup stops checking on its own; Try again checks once more.
    if (state !== "setting_up" || setupFailed) return;
    let active = true;
    let checking = false;
    const delayed = window.setTimeout(() => setSetupDelayed(true), EXECUTOR_SETUP_DELAYED_MS);
    const refresh = () => {
      if (checking) return;
      checking = true;
      void getExecutorSetupState()
        .then(async (setup) => {
          if (!active) return;
          if (setup.status === "ready") {
            await persistCompletion(() => active);
          } else if (setup.status === "failed") {
            setSetupFailed(true);
            setSetupDelayed(true);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          checking = false;
        });
    };
    const interval = window.setInterval(refresh, EXECUTOR_READY_POLL_MS);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearTimeout(delayed);
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [persistCompletion, setupFailed, state]);

  const retrySetupCheck = useCallback(async () => {
    const activeKey = workspaceKey;
    if (activeKey === null || retryingSetup) return;
    const isCurrent = () => currentWorkspace.current === activeKey;
    // Check again in place. The setup screen stays put with a spinner in
    // Try again, instead of flashing the loading page, so nothing shifts.
    setRetryingSetup(true);
    try {
      const setup = await getExecutorSetupState();
      if (!isCurrent()) return;
      if (setup.status === "ready") {
        await persistCompletion(isCurrent);
        return;
      }
      const failed = setup.status === "failed";
      setSetupFailed(failed);
      setSetupDelayed(failed);
      setState("setting_up");
    } catch {
      if (isCurrent()) {
        setSetupFailed(false);
        setSetupDelayed(false);
        setState("setting_up");
      }
    } finally {
      setRetryingSetup(false);
    }
  }, [persistCompletion, retryingSetup, workspaceKey]);

  const continueToConsole = useCallback(async () => {
    const activeKey = workspaceKey;
    if (activeKey === null || completingSetup) return;
    setCompletingSetup(true);
    try {
      await persistCompletion(() => currentWorkspace.current === activeKey);
    } finally {
      setCompletingSetup(false);
    }
  }, [completingSetup, persistCompletion, workspaceKey]);

  if (state === "complete") return <>{children}</>;

  if (state === "checking") return <PuffleLoadingScreen label="Loading your workspace..." />;

  return (
    <WorkspaceSetupView
      connectionError={completionError}
      continuing={completingSetup}
      onContinue={() => void continueToConsole()}
      onRetry={() => void retrySetupCheck()}
      onSignOut={() => void signOut({ redirectUrl: "/sign-in" })}
      retrying={retryingSetup}
      setupDelayed={setupDelayed}
      setupFailed={setupFailed}
    />
  );
}
