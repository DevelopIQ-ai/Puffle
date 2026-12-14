"use client";

import { useCallback, useMemo, type ReactNode } from "react";

import type { SetupConnectionIntent, SetupStatus, SetupStepId } from "@/lib/console-api";
import type { ConsoleView } from "@/lib/console-routes";
import { SETUP_CREDITS } from "@/lib/edition-flags";
import {
  productTourCopy,
  productTourWinBody,
  productTourWinSetupStep,
  type ProductTourStep,
  type ProductTourTip
} from "@/lib/product-tour";
import { useFirstShowable, useShownAfter, useTargetOnScreen, useTrueFor } from "./hooks";
import { SignpostTip } from "./signpost-tip";
import { tipButtons } from "./tip-buttons";
import { TipCallout } from "./tip-callout";
import { TipCard } from "./tip-card";
import { useTourJourney, type TourJourney } from "./use-tour-journey";

/**
 * ============================================================================
 * GETTING STARTED: THE TIPS ON SCREEN
 * ============================================================================
 * Draws the journey's current step. Which step that is, and the words, come
 * from `@/lib/product-tour` (the rules) and `@/lib/product-tour-steps` (the
 * steps); this folder only draws them.
 *
 *   index.tsx            ProductTour: picks what to draw for the current step
 *   use-tour-journey.ts  the current step, from what is stored and Setup
 *   use-stored-journey.ts  what is saved for this person, through /api/tour
 *   tip-buttons.ts       which buttons a tip gets, and what they do
 *   tip-callout.tsx      a tip pointing at a control
 *   tip-card.tsx         a card in the corner: welcome, wins, the finale
 *   signpost-tip.tsx     what is up next, on its sidebar row
 *   tip-body.tsx         the surface, title, line, buttons and X every tip shares
 *   hooks.ts             small hooks on one shared page clock
 *   page.ts              plain helpers that read and press the page
 *   signals.ts           how the console says a step was just done
 *   motion.tsx           the motion graphics a tip can open with, by name
 *   preview.ts           `?tour=preview` for local development
 * ============================================================================
 */

export { announceTourProgress } from "./signals";

export interface ProductTourProps {
  view: ConsoleView;
  /** Whether a chat with a session is open, rather than a new chat. */
  chatOpen: boolean;
  /** Whether Puffle is working on the open chat right now. */
  chatWorking: boolean;
  /** Setup as the console last read it, or null until it has. */
  setup: SetupStatus | null;
  /** Opens a page, for a tip's button, on a particular flow when it names one. */
  onNavigate: (view: ConsoleView, intent?: SetupConnectionIntent) => void;
  /** The Setup steps the journey will celebrate with its own win card, so Setup's toast can stay quiet for those. */
  onCelebratesChange?: (steps: ReadonlySet<SetupStepId>) => void;
  /** The pages whose own tip the person has not seen yet, for a dot on their sidebar row. */
  onUnseenChange?: (views: ReadonlySet<ConsoleView>) => void;
  /** Goes up each time the person asks Setup to restart the journey. */
  restartRequest?: number;
  /** Somewhere the tips are not for, like an agent's chat: none shows, and being here settles none. */
  paused?: boolean;
}

/**
 * Getting started, for new sign-ups and for anyone who restarts it from Setup:
 * each tip at its own moment, on the page where it is done, and closed for
 * good with its X. With nothing else on screen, a tip on the sidebar says
 * what is up next.
 */
export function ProductTour({ view, chatOpen, chatWorking, setup, onNavigate, onCelebratesChange, onUnseenChange, restartRequest = 0, paused = false }: ProductTourProps) {
  const onRestart = useCallback(() => onNavigate("chats"), [onNavigate]);
  const journey = useTourJourney({ view, chatOpen, chatWorking, setup, restartRequest, onRestart, onCelebratesChange, onUnseenChange, paused });
  if (journey === null) return null;

  // What is up next, on its sidebar row, for whenever this page has nothing of its own to show.
  const { signpost } = journey;
  const upNext = signpost === null || journey.hidden.has(signpost.id) ? null : (
    <Calm key={signpost.id}>
      <SignpostTip
        onClose={() => journey.hideHere(signpost.id)}
        onDismiss={journey.closeSignpost}
        onOpen={() => onNavigate(signpost.view)}
        signpost={signpost}
      />
    </Calm>
  );

  const { step } = journey.now;
  const tips = step === null ? [] : journey.now.tips.filter((tip) => !journey.hidden.has(tip.id));
  if (step === null || tips.length === 0) return upNext;
  return <StepTips journey={journey} onNavigate={onNavigate} otherwise={upNext} step={step} tips={tips} view={view} />;
}

/** How long a step's tips can have nothing on screen to point at before what is up next shows instead. */
const NOTHING_TO_POINT_AT_MS = 1_500;

/** The calm pause before each tip comes in, so one never lands on the heels of the last. */
const TIP_PAUSE_MS = 700;

/** Holds a tip back for a calm moment after it is due, then lets it ease in. Keyed by the tip, so each new one pauses. */
function Calm({ children }: { children: ReactNode }) {
  return useShownAfter(TIP_PAUSE_MS) ? children : null;
}

/**
 * The step's tips on this page, one at a time: the first with something on
 * screen to point at, and the next only once it is closed or used. If none
 * has anything to point at for a moment, like the model tip in a chat with no
 * model picker, what is up next shows instead, so the tour never sits blank.
 */
function StepTips({ journey, step, tips, view, onNavigate, otherwise }: {
  journey: TourJourney;
  step: ProductTourStep;
  tips: ProductTourTip[];
  view: ConsoleView;
  onNavigate: ProductTourProps["onNavigate"];
  otherwise: ReactNode;
}) {
  const targets = useMemo(() => tips.map((tip) => tip.targets), [tips]);
  const first = useFirstShowable(targets);
  if (useTrueFor(first === -1, NOTHING_TO_POINT_AT_MS)) return otherwise;
  const tip = tips[first];
  if (tip === undefined) return null;
  return (
    <Calm key={tip.id}>
      <StepTip journey={journey} onNavigate={onNavigate} step={step} tip={tip} view={view} />
    </Calm>
  );
}

/** One tip of the step on screen: a callout at what it points at, or else a card in the corner. */
function StepTip({ journey, step, tip, view, onNavigate }: {
  journey: TourJourney;
  step: ProductTourStep;
  tip: ProductTourTip;
  view: ConsoleView;
  onNavigate: ProductTourProps["onNavigate"];
}) {
  const { canManage } = journey.progress;
  const pointing = useTargetOnScreen(tip.targets);
  // A step that waits to be done is only hidden for this visit; anything else
  // is closed for good.
  const close = () => journey.waits ? journey.hideHere(tip.id) : journey.dismiss([tip.id]);
  const buttons = tipButtons({
    step,
    tip,
    upNext: journey.now.upNext,
    view,
    waits: journey.waits,
    alreadyDone: journey.alreadyDone,
    close,
    moveOn: journey.dismiss,
    navigate: onNavigate
  });

  const card = pointing ? undefined : tip.targets.find((target) => target.anchor === null);
  if (card === undefined) {
    return (
      <TipCallout
        buttons={buttons}
        canManage={canManage}
        id={tip.id}
        onClose={close}
        once={tip.once}
        placeholders={tip.placeholders}
        stays={journey.waits && !journey.alreadyDone}
        targets={tip.targets}
      />
    );
  }

  // A win is titled with Setup's name for the step it completed, with a tick,
  // and says the credits Setup gives for it.
  if (step.celebrates !== undefined) {
    const completed = journey.setup.steps.get(productTourWinSetupStep(step)!);
    return (
      <TipCard
        body={productTourWinBody(canManage, journey.now.upNext, {
          reward: completed?.reward ?? null,
          setupTotal: step.introducesCredits === true && SETUP_CREDITS ? journey.setup.total : undefined
        })}
        buttons={buttons}
        celebrate="burst"
        done
        id={tip.id}
        onClose={close}
        title={completed?.title ?? "Step complete"}
      />
    );
  }

  return (
    <TipCard
      animation={card.animation}
      body={productTourCopy(card.body, canManage)}
      buttons={buttons}
      celebrate={tip.celebration}
      id={tip.id}
      onClose={close}
      once={tip.once}
      title={productTourCopy(card.title, canManage)}
    />
  );
}
