"use client";

import * as React from "react";
import { cva } from "class-variance-authority";
import { CheckIcon, LoaderIcon, ResetIcon } from "@/components/ui/icons";
import { TickButton } from "@/components/svgs/tick-button";

import type {
  SetupConnectionIntent,
  SetupDestination,
  SetupGroup,
  SetupGroupId,
  SetupStatus,
  SetupStep,
  SetupStepId,
} from "@/lib/console-api";
import { ActionButton } from "@/components/ui/action-button";
import { CardGroup } from "@/components/ui/card-group";
import { PillLabel } from "@/components/ui/pill-label";
import { PaneHeader } from "./pane-header";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "./page-skeleton";
import { useToast } from "@/components/ui/toast-indicator";
import { productTourRewardTotal } from "@/lib/product-tour";
import { cn } from "@/lib/utils";

/**
 * ============================================================================
 * PUFFLE SETUP / ONBOARDING CHECKLIST
 * ============================================================================
 * Developer Guide:
 * - Adding steps: Define new catalog entries in `SETUP_CATALOG` (`src/lib/server/setup.ts`).
 *   Each step automatically maps to its group and destination.
 * - Adding groups: New groups with custom scopes (`scopeLabel`) and `subtitle` will
 *   automatically render with standard card styling.
 * - Changing rewards/credits: The progress bar and banner automatically adapt to any
 *   step count or credit amounts (from small balances to hundreds of dollars).
 * - Action Column states: Handled automatically by `<StepAction />`:
 *   1. Completed: Green checkmark + completed word (✓ Connected / ✓ Completed)
 *   2. Claimable: Solid green button (Claim $X.XX) + celebration confetti on click
 *   3. Waiting for manager: Neutral status pill (Ready to claim)
 *   4. Incomplete / Actionable: Outline button (Connect service, Add to Slack)
 * ============================================================================
 */

/** Resolves group scope badge text with fallback for custom groups */
function resolveGroupScope(group: SetupGroup): string {
  if (group.scopeLabel) return group.scopeLabel;
  if (group.id === "set-up") return "workspace";
  if (group.id === "use") return "you";
  return "workspace";
}

/** Resolves group subtitle with fallback for custom groups */
function resolveGroupSubtitle(group: SetupGroup): string {
  if (group.subtitle) return group.subtitle;
  if (group.id === "set-up") {
    return "Done once for the whole workspace.";
  }
  if (group.id === "use") {
    return "Each teammate earns these on their own.";
  }
  return "Finish these to earn credits.";
}

/** Status label when a step destination is completed */
function completedLabel(destination: SetupDestination): string {
  return destination === "connections" || destination === "models" ? "Connected" : "Completed";
}

/**
 * The two button looks Setup uses: the green claim and the outline action that
 * opens where a step is done. Same height, radius and type, so a row never
 * shifts when its action changes.
 */
const setupButtonVariants = cva(
  "setup-action-button inline-flex h-[30px] min-w-[76px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--puffle-radius-md)] px-3.5 text-action leading-none transition-colors cursor-pointer disabled:pointer-events-none disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--puffle-border-strong)]",
  {
    variants: {
      variant: {
        claim: "bg-[var(--puffle-success)] font-medium text-white hover:bg-[var(--puffle-success-hover)]",
        outline:
          "border border-[var(--puffle-border)] bg-[var(--puffle-surface)] font-medium text-[var(--puffle-text)] shadow-[0_1px_1px_rgba(0,0,0,0.03)] hover:border-[var(--puffle-border-strong)] hover:bg-[var(--puffle-page)]",
      },
    },
  }
);

/** A flat grey label for scopes and for states the viewer cannot act on. */
const setupChip =
  "inline-flex h-[22px] shrink-0 items-center whitespace-nowrap rounded-[var(--puffle-radius-sm)] bg-[var(--puffle-chip)] px-2 text-chip leading-none text-puffle select-none";

/** How a confetti burst is thrown; every field has the usual burst's value by default. */
export interface ConfettiBurstOptions {
  /** The direction it is thrown, in radians: -π/2 is straight up. */
  angle?: number;
  /** How widely it fans out around that direction, in radians. */
  spread?: number;
  /** How many pieces. */
  count?: number;
  /** How hard it is thrown. */
  power?: number;
  /** How many frames a piece lasts, at least. */
  life?: number;
}

/** Silky-smooth 60fps GPU-accelerated sparkle & confetti burst */
export function triggerConfettiBurst(originX?: number, originY?: number, options: ConfettiBurstOptions = {}) {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const canvas = document.createElement("canvas");
  canvas.style.position = "fixed";
  canvas.style.top = "0";
  canvas.style.left = "0";
  canvas.style.width = "100vw";
  canvas.style.height = "100vh";
  canvas.style.pointerEvents = "none";
  canvas.style.zIndex = "99999";
  canvas.style.transform = "translateZ(0)";
  canvas.style.willChange = "transform";
  document.body.appendChild(canvas);

  const ctx = canvas.getContext?.("2d", { alpha: true });
  if (!ctx) {
    canvas.remove();
    return;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = window.innerWidth;
  const height = window.innerHeight;
  canvas.width = width * dpr;
  canvas.height = height * dpr;

  const startX = originX ?? width / 2;
  const startY = originY ?? height / 2;

  const palette = [
    "#0E943C", // Puffle green
    "#22C55E", // Soft green
    "#86EFAC", // Mint highlight
    "#248719", // Deep green
    "#FBBF24", // Amber sparkle
    "#F59E0B", // Warm gold
    "#FFFFFF", // Star shimmer
  ];

  interface Particle {
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    color: string;
    rotation: number;
    vRot: number;
    wobble: number;
    vWobble: number;
    life: number;
    maxLife: number;
    shape: "circle" | "ribbon" | "sparkle";
  }

  const { angle: aim = -Math.PI / 2, spread = 1.6, count = 54, power = 1, life = 70 } = options;
  const particles: Particle[] = Array.from({ length: count }, (_, i) => {
    const angle = aim + (Math.random() - 0.5) * spread;
    const speed = (Math.random() * 8 + 4) * power;
    const maxLife = Math.floor(Math.random() * 35 + life);

    return {
      x: startX + (Math.random() - 0.5) * 14,
      y: startY + (Math.random() - 0.5) * 8,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - Math.random() * 1.8,
      size: Math.random() * 4.2 + 2.4,
      color: palette[Math.floor(Math.random() * palette.length)],
      rotation: Math.random() * Math.PI * 2,
      vRot: (Math.random() - 0.5) * 0.12,
      wobble: Math.random() * Math.PI * 2,
      vWobble: Math.random() * 0.06 + 0.03,
      life: 0,
      maxLife,
      shape: i % 3 === 0 ? "sparkle" : i % 3 === 1 ? "circle" : "ribbon",
    };
  });

  let frameId: number;

  const render = () => {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    let alive = false;

    for (const p of particles) {
      p.life += 1;
      if (p.life >= p.maxLife) continue;
      alive = true;

      const progress = p.life / p.maxLife;
      const alpha = Math.max(0, 1 - Math.pow(progress, 1.8));
      const scale = progress > 0.75 ? 1 - (progress - 0.75) / 0.25 : 1;

      p.x += p.vx + Math.sin(p.wobble) * 0.7;
      p.y += p.vy;
      p.vx *= 0.97;
      p.vy = (p.vy + 0.16) * 0.985;
      p.rotation += p.vRot;
      p.wobble += p.vWobble;

      const cosW = Math.cos(p.wobble);
      const cosR = Math.cos(p.rotation) * scale;
      const sinR = Math.sin(p.rotation) * scale;

      ctx.setTransform(
        cosR * dpr,
        sinR * dpr,
        -sinR * cosW * dpr,
        cosR * cosW * dpr,
        p.x * dpr,
        p.y * dpr
      );

      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;

      if (p.shape === "circle") {
        ctx.beginPath();
        ctx.arc(0, 0, p.size * 0.6, 0, Math.PI * 2);
        ctx.fill();
      } else if (p.shape === "sparkle") {
        const s = p.size * 1.15;
        ctx.beginPath();
        ctx.moveTo(0, -s);
        ctx.quadraticCurveTo(0, 0, s, 0);
        ctx.quadraticCurveTo(0, 0, 0, s);
        ctx.quadraticCurveTo(0, 0, -s, 0);
        ctx.quadraticCurveTo(0, 0, 0, -s);
        ctx.fill();
      } else {
        ctx.fillRect(-p.size * 0.7, -p.size * 0.4, p.size * 1.4, p.size * 0.8);
      }
    }

    if (alive) {
      frameId = requestAnimationFrame(render);
    } else {
      cancelAnimationFrame(frameId);
      canvas.remove();
    }
  };

  frameId = requestAnimationFrame(render);
}

/**
 * The big finish: confetti thrown in from all four corners of the screen
 * towards the middle at once. Reduced motion skips it.
 */
export function triggerCornerConfetti() {
  if (typeof window === "undefined") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const width = window.innerWidth;
  const height = window.innerHeight;
  const corners: readonly [number, number, number][] = [
    [0, height, -Math.PI / 4],
    [width, height, (-3 * Math.PI) / 4],
    [0, 0, Math.PI / 5],
    [width, 0, (4 * Math.PI) / 5]
  ];
  for (const [x, y, angle] of corners) {
    triggerConfettiBurst(x, y, { angle, spread: 0.9, count: 110, power: 2.2, life: 120 });
  }
}

/**
 * Adaptive horizontal progress bar.
 * - Renders segmented capsules for <= 6 steps.
 * - Automatically switches to a continuous smooth progress track if total > 6.
 */
export function SetupProgressBar({
  completed,
  total,
  className,
}: {
  completed: number;
  total: number;
  className?: string;
}) {
  const safeTotal = Math.max(total, 1);
  const percentage = Math.min(Math.max((completed / safeTotal) * 100, 0), 100);

  if (total <= 6) {
    return (
      <div
        role="progressbar"
        aria-valuenow={completed}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-label={`${completed} of ${total} steps complete`}
        className={cn("flex items-center gap-1 shrink-0", className)}
      >
        {Array.from({ length: safeTotal }).map((_, i) => (
          <span
            key={i}
            className={cn(
              "h-1.5 w-5 sm:w-6 rounded-full transition-all duration-300",
              i < completed
                ? "bg-[var(--puffle-success)]"
                : "bg-[var(--puffle-tray)]"
            )}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      role="progressbar"
      aria-valuenow={completed}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-label={`${completed} of ${total} steps complete`}
      className={cn(
        "relative h-1.5 w-24 sm:w-32 overflow-hidden rounded-full bg-[var(--puffle-tray)] shrink-0",
        className
      )}
    >
      <div
        className="h-full rounded-full bg-[var(--puffle-success)] transition-all duration-300 ease-out"
        style={{ width: `${percentage}%` }}
      />
    </div>
  );
}

export interface SetupSummaryBannerProps {
  completed: number;
  total: number;
  rewardSummary: { claimed: string; total: string } | null;
  className?: string;
}

/** Top single-line summary card showing progress bar and rewards */
export function SetupSummaryBanner({
  completed,
  total,
  rewardSummary,
  className,
}: SetupSummaryBannerProps) {
  return (
    <section
      className={cn(
        "w-full rounded-[var(--puffle-radius-lg)] bg-[var(--puffle-tray)] p-[5px]",
        className
      )}
      aria-label="Setup progress and rewards"
    >
      <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-[var(--puffle-radius-md)] bg-[var(--puffle-panel)] shadow-[var(--puffle-panel-shadow)] px-4 py-3">
        <div className="flex items-center gap-3 min-w-0">
          <SetupProgressBar completed={completed} total={total} />
          <span className="text-item-title text-puffle whitespace-nowrap">
            {completed} of {total} steps
          </span>
        </div>

        {rewardSummary !== null && (
          <div className="flex items-baseline gap-1.5 text-right shrink-0">
            <span className="text-item-title tabular-nums text-puffle">
              {rewardSummary.claimed} of {rewardSummary.total}
            </span>
            <span className="text-body text-puffle-muted">
              earned
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

export type ClaimAnimationState = "idle" | "claiming" | "tick" | "completed";

export interface StepActionProps {
  step: SetupStep;
  groupId: SetupGroupId;
  canManage: boolean;
  isClaiming: boolean;
  claimState?: ClaimAnimationState;
  onClaim: (stepId: SetupStepId, event: React.MouseEvent) => void;
  onOpenDestination: (destination: SetupDestination, connectionIntent?: SetupConnectionIntent) => void;
}

/**
 * Reusable action column component with 4 distinct states:
 * 1. Completed: checkmark + status word
 * 2. Claimable: contrast button (Claim $X.XX) -> Spinner -> TickButton -> Completed post-state
 * 3. Locked / Waiting: neutral status badge
 * 4. Incomplete / Actionable: outline button (Connect service, Add to Slack)
 */
export function StepAction({
  step,
  groupId,
  canManage,
  isClaiming,
  claimState = "idle",
  onClaim,
  onOpenDestination,
}: StepActionProps) {
  const isClaimed = step.complete && step.claimed;
  const isWorkspaceScoped = groupId === "set-up" || groupId === "knowledge";
  const userCanManage = !isWorkspaceScoped || canManage;
  const rewardLabel = step.reward?.label;
  const canClaimStep = step.complete && !step.claimed && rewardLabel !== undefined && canManage;
  const waitingForManager = step.complete && !step.claimed && rewardLabel !== undefined && !canManage;
  const adminRequired = !step.complete && !userCanManage;

  const inClaimingState = claimState === "claiming" || isClaiming;
  const inTickState = claimState === "tick";
  const inCompletedState = claimState === "completed" || isClaimed || (step.complete && step.reward === null);

  return (
    <div className="flex items-center justify-end shrink-0 gap-2 pl-2 max-sm:w-full max-sm:justify-start max-sm:pl-[34px] empty:hidden">
      {step.metadataBadge && (
        <span className={setupChip}>{step.metadataBadge}</span>
      )}

      {inTickState ? (
        <div className="animate-in zoom-in-75 fade-in duration-300 flex items-center justify-center text-[var(--puffle-success)]">
          <TickButton size={28} />
        </div>
      ) : inCompletedState ? (
        <span className="inline-flex items-center gap-1.5 text-action text-[var(--puffle-success-text)] select-none animate-in fade-in duration-300">
          <CheckIcon aria-hidden="true" className="size-3.5" />
          <span>{completedLabel(step.destination)}</span>
        </span>
      ) : canClaimStep && rewardLabel !== undefined ? (
        <button
          type="button"
          disabled={inClaimingState}
          onClick={(e: React.MouseEvent<HTMLButtonElement>) => onClaim(step.id, e)}
          className={setupButtonVariants({ variant: "claim" })}
        >
          {inClaimingState ? (
            <LoaderIcon className="size-3.5 animate-spin shrink-0" />
          ) : (
            `Claim ${rewardLabel}`
          )}
        </button>
      ) : waitingForManager ? (
        <span className={cn(setupChip, "text-[var(--puffle-text-muted)]")}>Admin can claim</span>
      ) : adminRequired ? (
        <span className={cn(setupChip, "text-[var(--puffle-text-muted)]")}>Admin required</span>
      ) : !step.complete ? (
        <button
          type="button"
          data-tour="setup-step"
          data-tour-label={step.title}
          onClick={() => onOpenDestination(step.destination, step.connectionIntent)}
          className={setupButtonVariants({ variant: "outline" })}
        >
          {step.actionLabel}
        </button>
      ) : null}
    </div>
  );
}

export interface SetupStepRowProps {
  step: SetupStep;
  groupId: SetupGroupId;
  isRecommendedNext: boolean;
  canManage: boolean;
  isClaiming: boolean;
  claimState?: ClaimAnimationState;
  onClaim: (stepId: SetupStepId, event: React.MouseEvent) => void;
  onOpenDestination: (destination: SetupDestination, connectionIntent?: SetupConnectionIntent) => void;
}

/** Individual checklist item row */
export function SetupStepRow({
  step,
  groupId,
  isRecommendedNext,
  canManage,
  isClaiming,
  claimState = "idle",
  onClaim,
  onOpenDestination,
}: SetupStepRowProps) {
  const isClaimed = step.complete && step.claimed;

  return (
    <article
      className={cn(
        "flex min-h-[62px] items-center justify-between gap-4 px-4 py-3 select-none max-sm:flex-wrap max-sm:gap-y-2",
        step.complete && "complete"
      )}
      key={step.id}
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <span
          aria-label={step.complete ? "Completed" : "Not completed"}
          className={cn(
            "flex size-[22px] shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors",
            step.complete
              ? "border-[var(--puffle-success)] bg-[var(--puffle-success)] text-white"
              : "border-[var(--puffle-text-muted)] text-transparent"
          )}
          role="img"
        >
          {step.complete ? (
            <CheckIcon className="size-3.5 shrink-0" />
          ) : null}
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center flex-wrap gap-2">
            <h3
              className={cn(
                "text-item-title text-puffle",
                step.complete && "line-through decoration-[var(--puffle-text-muted)] text-puffle-muted"
              )}
            >
              {step.title}
            </h3>

            {isRecommendedNext && !step.complete && (
              <span className={setupChip}>Next</span>
            )}

            {/* A collected reward keeps its amount and strikes it through, so a
                claimed step still says what it paid without the word claimed. */}
            {step.reward !== null && (
              <PillLabel
                aria-label={isClaimed ? `${step.reward.label} claimed` : undefined}
                variant="reward"
                className={cn(
                  "tabular-nums",
                  isClaimed && "line-through text-[var(--puffle-text-muted)] border-[var(--puffle-border)]"
                )}
              >
                {step.reward.label}
              </PillLabel>
            )}
          </div>

          <p className="mt-0.5 text-body text-puffle-muted">
            {step.description}
          </p>
        </div>
      </div>

      <StepAction
        step={step}
        groupId={groupId}
        canManage={canManage}
        isClaiming={isClaiming}
        claimState={claimState}
        onClaim={onClaim}
        onOpenDestination={onOpenDestination}
      />
    </article>
  );
}

export interface SetupPaneProps {
  setup: SetupStatus | null;
  loading: boolean;
  canManage?: boolean;
  claimingStepId?: SetupStepId | null;
  onClaim: (stepId: SetupStepId) => Promise<void> | void;
  onOpenDestination: (destination: SetupDestination, connectionIntent?: SetupConnectionIntent) => void;
  onRetry?: () => void;
  /** Starts the Getting started tips over from the beginning. */
  onRestartTour?: () => void;
  className?: string;
}

/**
 * Main Setup checklist pane component
 */
export function SetupPane({
  setup,
  loading,
  canManage: canManageProp,
  claimingStepId = null,
  onClaim,
  onOpenDestination,
  onRetry,
  onRestartTour,
  className,
}: SetupPaneProps) {
  const { showToast } = useToast();
  const [localClaimed, setLocalClaimed] = React.useState<Record<string, boolean>>({});
  const [claimStates, setClaimStates] = React.useState<Record<string, ClaimAnimationState>>({});

  const canManage = canManageProp ?? setup?.canManage ?? setup?.canClaim ?? false;

  const handleClaim = async (stepId: SetupStepId, event: React.MouseEvent) => {
    const rect = event.currentTarget.getBoundingClientRect();

    // 1. Enter claiming / spinner state
    setClaimStates((prev) => ({ ...prev, [stepId]: "claiming" }));

    try {
      await Promise.resolve(onClaim(stepId));
    } catch (e) {
      console.error("Failed to claim setup reward:", e);
      setClaimStates((prev) => ({ ...prev, [stepId]: "idle" }));
      showToast("Failed to claim setup reward", "error");
      return;
    }

    // 2. Transition to tick icon state & burst sparkles
    setClaimStates((prev) => ({ ...prev, [stepId]: "tick" }));
    triggerConfettiBurst(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const reward = setup?.groups.flatMap((group) => group.steps).find((step) => step.id === stepId)?.reward;
    showToast(reward ? `Claimed ${reward.label} in credits` : "Reward claimed", "success");

    // 3. After presentation of tick animation with sparkles, settle to post-state
    window.setTimeout(() => {
      setLocalClaimed((prev) => ({ ...prev, [stepId]: true }));
      setClaimStates((prev) => ({ ...prev, [stepId]: "completed" }));
    }, 1100);
  };

  if (loading) {
    return (
      // The same loader the shell drew before this pane mounted, so the wait reads once.
      <PageSkeleton className={className} blocks={PAGE_SKELETONS.setup} label={PAGE_SKELETON_LABELS.setup} />
    );
  }

  if (setup === null) {
    return (
      <div data-slot="setup-pane" className={cn("content pb-8 space-y-6", className)}>
        <PaneHeader title="Puffle setup" subtitle="Could not load your workspace setup." />
        {onRetry !== undefined && (
          <button
            type="button"
            onClick={onRetry}
            className={setupButtonVariants({ variant: "outline" })}
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  // Find the first incomplete step globally for next-step recommendation highlight
  let recommendedStepId: string | null = null;
  for (const group of setup.groups) {
    const firstIncomplete = group.steps.find((s) => !s.complete && !localClaimed[s.id]);
    if (firstIncomplete) {
      recommendedStepId = firstIncomplete.id;
      break;
    }
  }

  return (
    <div data-slot="setup-pane" className={cn("content pb-8 space-y-6", className)}>
      {/* Pane Header */}
      <PaneHeader
        title="Puffle setup"
        subtitle={setup.rewardSummary === null ? "Finish these steps to set up your workspace." : "Finish these steps to earn credits."}
        action={onRestartTour === undefined ? undefined : (
          <ActionButton onClick={onRestartTour} variant="outline">
            <ResetIcon aria-hidden />
            Restart tour
          </ActionButton>
        )}
      />

      {/* Top summary row: anchored single-line card with horizontal progress bar.
          Getting started points at it, naming what all of setup is worth. */}
      <div data-tour="setup-summary" data-tour-label={productTourRewardTotal(setup.rewardSummary?.total) ?? undefined}>
        <SetupSummaryBanner
          completed={setup.completed}
          total={setup.total}
          rewardSummary={setup.rewardSummary}
        />
      </div>

      {/* Step Groups */}
      <div className="space-y-6">
        {setup.groups.map((group) => (
          <CardGroup
            key={group.id}
            aria-labelledby={`setup-group-${group.id}`}
            title={
              <div className="flex items-center gap-2">
                <span id={`setup-group-${group.id}`} className="text-section-title text-puffle">
                  {group.title}
                </span>
                <span className={setupChip}>{resolveGroupScope(group)}</span>
              </div>
            }
            subtitle={resolveGroupSubtitle(group)}
            variant="ghost"
            layout="none"
            headerClassName="mb-2.5 px-1"
            contentClassName="rounded-[var(--puffle-radius-lg)] bg-[var(--puffle-tray)] p-1"
          >
            <div className="w-full overflow-hidden rounded-[var(--puffle-radius-md)] border border-[var(--puffle-panel-border)] bg-[var(--puffle-panel)] shadow-[var(--puffle-panel-shadow)] dark:border-0 divide-y divide-[var(--puffle-panel-border)]">
              {group.steps.map((rawStep, idx) => {
                const isStepClaimed = rawStep.claimed || localClaimed[rawStep.id];
                const step = {
                  ...rawStep,
                  complete: rawStep.complete,
                  claimed: isStepClaimed,
                  reward: rawStep.reward,
                };
                return (
                  <SetupStepRow
                    key={step.id}
                    step={step}
                    groupId={group.id}
                    isRecommendedNext={step.id === recommendedStepId}
                    canManage={canManage}
                    isClaiming={claimingStepId === step.id}
                    claimState={claimStates[step.id] || (claimingStepId === step.id ? "claiming" : "idle")}
                    onClaim={handleClaim}
                    onOpenDestination={onOpenDestination}
                  />
                );
              })}
            </div>
          </CardGroup>
        ))}
      </div>
    </div>
  );
}
