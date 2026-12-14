"use client";

import { PuffleMark } from "@/components/puffle-mark";
import { useIdentityAuth, useIdentityUser } from "@/lib/identity";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { completeMemberOnboardingStep as completeMemberOnboardingStepRequest, getMemberOnboardingProgress, prefetchConsoleShell, type BillingState, type MemberOnboardingProgress, type MemberOnboardingStep, type WorkspaceAccessState } from "@/lib/console-api";
import { PaidPlanPicker, chooseFreePlan, getBilling, getWorkspaceAccess } from "@/lib/edition";
import { PuffleErrorIcon } from "@/components/puffle-error-icon";
import { PuffleLoadingScreen } from "@/components/puffle-loading";
import { consoleViewForPath } from "@/lib/console-routes";
import { bindQueryCacheRole, peekQuery, queryCacheScopeFor, setQueryCacheScope } from "@/lib/query-cache";
// Slack connect is not part of onboarding for now; members who want it can
// add it themselves from Plugins. Restore the SlackOnboardingGate wrapper
// below to bring the prompt back.
// import { SlackOnboardingGate } from "./slack-onboarding";
import { WorkspaceSetupGate } from "./workspace-setup-onboarding";

type AccessState = "idle" | "checking" | "granted" | "plans" | "error";
interface UserAccessState {
  userId: string;
  value: AccessState;
  billing: BillingState | null;
}

interface MemberOnboardingState {
  key: string;
  progress: MemberOnboardingProgress | null;
}

function activePlan(access: WorkspaceAccessState): boolean {
  if (access.planExpiresAt === null) return false;
  return new Date(access.planExpiresAt).getTime() > Date.now();
}

function hasWorkspaceAccess(access: WorkspaceAccessState): boolean {
  return access.bypassed || activePlan(access) || access.freePlan === "claimed";
}

function billingAccess(billing: BillingState): WorkspaceAccessState {
  return {
    bypassed: billing.bypassed,
    freePlan: billing.freePlan,
    planExpiresAt: billing.balance.planExpiresAt
  };
}

function returningFromCheckout(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("billing") === "success";
}

function cleanCheckoutReturn() {
  const url = new URL(window.location.href);
  url.searchParams.delete("billing");
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

function wait(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

const BILLING_CHECK_TIMEOUT_MS = 15_000;

export function billingCheckController(
  timeoutMs = BILLING_CHECK_TIMEOUT_MS
): { controller: AbortController; cancel: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    controller,
    cancel: () => clearTimeout(timer)
  };
}

async function readOnboardingAccess(signal: AbortSignal): Promise<WorkspaceAccessState> {
  // A cold read gets one fresh deadline before the overall check expires.
  // Only this read is repeated; payment and free-credit writes are not replayed.
  for (let attempt = 0; ; attempt += 1) {
    const deadline = billingCheckController(7_000);
    try {
      return await getWorkspaceAccess(AbortSignal.any([signal, deadline.controller.signal]));
    } catch (cause) {
      if (attempt > 0 || signal.aborted || !deadline.controller.signal.aborted) throw cause;
    } finally {
      deadline.cancel();
    }
  }
}

/**
 * A workspace that is still eligible for the free launch credit gets it
 * claimed here without being asked. Only a workspace with no credit and no
 * plan is held on the paid plan choice.
 */
export function OnboardingGate({ children }: { children: ReactNode }) {
  const { isLoaded, user } = useIdentityUser();
  const { isLoaded: authLoaded, orgId, userId, orgRole } = useIdentityAuth();
  // The gate's own reads are the first this person makes, so the read cache
  // is bound here, before them. Idempotent, and inert until both ids are known.
  setQueryCacheScope(queryCacheScopeFor(orgId, userId));
  bindQueryCacheRole(orgRole);
  const [access, setAccess] = useState<UserAccessState>({ userId: "", value: "idle", billing: null });
  const [onboarding, setOnboarding] = useState<MemberOnboardingState>({ key: "", progress: null });
  const [selectionPending, setSelectionPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accessCheckRunning = useRef<string | null>(null);

  useEffect(() => {
    if (!isLoaded || user == null) return;
    // Everything the shell and the addressed page are about to read starts
    // now, beside the access check, instead of one hop after another once they mount.
    prefetchConsoleShell(consoleViewForPath(window.location.pathname));
    void checkAccess();
  }, [isLoaded, user?.id]);

  const accessState = user != null && access.userId === user.id ? access.value : "idle";
  const checkedBilling = user != null && access.userId === user.id ? access.billing : null;
  const onboardingKey = isLoaded && user != null && authLoaded && orgId ? `${orgId}:${user.id}` : null;

  useEffect(() => {
    if (accessState !== "granted" || onboardingKey === null) return;
    let active = true;
    setOnboarding({ key: onboardingKey, progress: peekQuery<MemberOnboardingProgress>(["onboarding"]) ?? null });
    void getMemberOnboardingProgress()
      .then((progress) => {
        if (active) setOnboarding({ key: onboardingKey, progress });
      })
      .catch(() => {
        // Workspace setup and Slack are optional. An unavailable progress read must not
        // turn a transient API failure into a dashboard-wide blocker.
        if (active) setOnboarding({ key: onboardingKey, progress: { completedSteps: ["github", "slack"] } });
      });
    return () => {
      active = false;
    };
  }, [accessState, onboardingKey]);

  const completeOnboardingStep = useCallback(async (step: MemberOnboardingStep) => {
    const progress = await completeMemberOnboardingStepRequest(step);
    if (onboardingKey !== null) setOnboarding({ key: onboardingKey, progress });
  }, [onboardingKey]);

  const completeWorkspaceSetup = useCallback(() => completeOnboardingStep("github"), [completeOnboardingStep]);
  // const completeSlack = useCallback(() => completeOnboardingStep("slack"), [completeOnboardingStep]);

  if (!isLoaded || user == null) return <OnboardingLoading label="Loading your workspace..." />;

  async function checkAccess() {
    if (user == null || accessCheckRunning.current === user.id) return;
    const checkedUserId = user.id;
    accessCheckRunning.current = checkedUserId;
    setAccess({ userId: checkedUserId, value: "checking", billing: null });
    setError(null);
    const checkoutReturn = returningFromCheckout();
    const billingCheck = billingCheckController();
    // The last decision opens the workspace at once while this check runs. A
    // plan that lapsed since is not trusted, and a refusal below still lands
    // on the plans screen.
    const remembered = peekQuery<WorkspaceAccessState>(["billing-access"]);
    if (!checkoutReturn && remembered !== undefined && hasWorkspaceAccess(remembered)) {
      setAccess({ userId: checkedUserId, value: "granted", billing: null });
    }

    try {
      if (!checkoutReturn) {
        const currentAccess = await readOnboardingAccess(billingCheck.controller.signal);
        if (hasWorkspaceAccess(currentAccess)) {
          if (accessCheckRunning.current === checkedUserId) {
            setAccess({ userId: checkedUserId, value: "granted", billing: null });
          }
          return;
        }
      }
      const attempts = checkoutReturn ? 4 : 1;
      let billing: BillingState | null = null;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        billing = await getBilling("30d", billingCheck.controller.signal);
        if (hasWorkspaceAccess(billingAccess(billing))) break;
        if (attempt < attempts - 1) await wait(1_500);
      }

      if (checkoutReturn) cleanCheckoutReturn();
      if (accessCheckRunning.current !== checkedUserId) return;
      if (billing !== null && hasWorkspaceAccess(billingAccess(billing))) {
        setAccess({ userId: checkedUserId, value: "granted", billing });
        return;
      }
      if (billing?.canManage === true && billing.freePlan === "eligible") {
        billing = await claimFree(billingCheck.controller.signal);
        if (accessCheckRunning.current !== checkedUserId) return;
        if (hasWorkspaceAccess(billingAccess(billing))) {
          setAccess({ userId: checkedUserId, value: "granted", billing });
          return;
        }
      }

      setAccess({ userId: checkedUserId, value: "plans", billing });
      if (checkoutReturn) {
        setError("Your payment is still processing. Try again in a moment.");
      }
    } catch {
      if (accessCheckRunning.current === checkedUserId) {
        setAccess({ userId: checkedUserId, value: "error", billing: null });
        setError("We couldn’t check your plan. Please try again.");
      }
    } finally {
      billingCheck.cancel();
      if (accessCheckRunning.current === checkedUserId) accessCheckRunning.current = null;
    }
  }

  async function claimFree(signal: AbortSignal): Promise<BillingState> {
    try {
      await chooseFreePlan();
    } catch (cause) {
      const alreadyClaimed = typeof cause === "object"
        && cause !== null
        && "status" in cause
        && cause.status === 409;
      if (!alreadyClaimed) throw cause;
    }
    return getBilling("30d", signal);
  }

  if (accessState === "granted") {
    if (onboardingKey === null || onboarding.key !== onboardingKey || onboarding.progress === null) {
      return <OnboardingLoading label="Loading your workspace..." />;
    }
    // SlackOnboardingGate is commented out so onboarding never asks members to
    // connect Slack; Slack stays available from Plugins. Its previous wrapper:
    // <SlackOnboardingGate
    //   complete={onboarding.progress.completedSteps.includes("slack")}
    //   onComplete={completeSlack}
    // >...</SlackOnboardingGate>
    return (
      <WorkspaceSetupGate
        complete={onboarding.progress.completedSteps.includes("github")}
        onComplete={completeWorkspaceSetup}
      >
        {children}
      </WorkspaceSetupGate>
    );
  }

  if (accessState === "idle" || accessState === "checking") {
    return <OnboardingLoading label={returningFromCheckout() ? "Confirming your plan..." : "Loading your workspace..."} />;
  }

  if (accessState === "error") {
    return <OnboardingRetry error={error} onRetry={() => void checkAccess()} />;
  }

  return (
    <OnboardingCredits
      canManage={checkedBilling?.canManage === true}
      disabled={selectionPending}
      error={error}
      onAccessRefresh={() => void checkAccess()}
      onCheckoutError={setError}
      onPendingChange={setSelectionPending}
    />
  );
}

export function OnboardingLoading({ label }: { label: string }) {
  return (
    <PuffleLoadingScreen label={label} />
  );
}

export function OnboardingRetry({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  return (
    <main className="min-h-screen w-full bg-background flex items-center justify-center font-sans px-6 sm:px-12 py-12 sm:py-16">
      <section aria-labelledby="onboarding-retry-title" className="w-full max-w-[460px] flex flex-col items-center text-center">
        <div className="flex justify-center mb-5 sm:mb-6">
          <div className="size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2 shadow-2xs">
            <PuffleErrorIcon className="size-7" />
          </div>
        </div>
        <h1
          className="text-display text-[#3F3F3F] dark:text-[color:var(--puffle-text)]"
          id="onboarding-retry-title"
        >
          We hit a temporary problem
        </h1>
        <p className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-2.5 max-w-[420px]" role="alert">
          {error ?? "We couldn’t check your plan. Please try again."}
        </p>
        <button
          className="mt-7 inline-flex items-center gap-2 rounded-[8px] !bg-puffle-fill hover:!bg-puffle-fill/90 active:!bg-puffle-fill/80 !text-puffle-on-fill px-4 py-2.5 text-action shadow-sm hover:shadow-md active:scale-[0.99] transition-all cursor-pointer border-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
          onClick={onRetry}
          type="button"
        >
          Try again
        </button>
      </section>
    </main>
  );
}

interface OnboardingCreditsProps {
  canManage: boolean;
  disabled: boolean;
  error: string | null;
  onAccessRefresh: () => void;
  onCheckoutError: (error: string | null) => void;
  onPendingChange: (pending: boolean) => void;
}

export function OnboardingCredits({
  canManage,
  disabled,
  error,
  onAccessRefresh,
  onCheckoutError,
  onPendingChange
}: OnboardingCreditsProps) {
  return (
    <main className="min-h-screen w-full bg-background flex items-center justify-center font-sans px-6 sm:px-12 py-12 sm:py-16">
      <section aria-labelledby="onboarding-credits-title" className="w-full max-w-[680px] flex flex-col items-center text-center">
        {/* Puffle mark */}
        <div className="flex justify-center mb-5 sm:mb-6">
          <div className="size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2.5 shadow-2xs">
            <PuffleMark aria-hidden="true" className="size-6 object-contain" />
          </div>
        </div>

        <h1
          className="text-display text-[#3F3F3F] dark:text-[color:var(--puffle-text)]"
          id="onboarding-credits-title"
        >
          Add credits
        </h1>
        <p className="text-body text-[#71717A] dark:text-[color:var(--puffle-text-muted)] mt-2.5 max-w-[420px]">
          Your workspace is out of credits. Add credits to keep using Puffle.
        </p>

        {/* Reserved line so a checkout error does not shift the layout */}
        <div className="min-h-[2.25rem] pt-3">
          {error !== null ? <p className="text-caption text-destructive" role="alert">{error}</p> : null}
        </div>

        <PaidPlanPicker
          canManage={canManage}
          disabled={disabled}
          onAccessRefresh={onAccessRefresh}
          onCheckoutError={onCheckoutError}
          onPendingChange={onPendingChange}
          returnSurface="onboarding"
          variant="onboarding"
        />
      </section>
    </main>
  );
}
