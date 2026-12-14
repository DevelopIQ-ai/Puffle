"use client";

import { useIdentityAuth, useIdentityUser } from "@/lib/identity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getSetup, type SetupStatus, type SetupStepId } from "@/lib/console-api";
import type { ConsoleView } from "@/lib/console-routes";
import {
  productTourAlreadyDone,
  productTourDoneAt,
  productTourEligible,
  productTourCelebrates,
  productTourPriorId,
  productTourSetupFacts,
  productTourSignpost,
  productTourStepDone,
  productTourStepsFor,
  productTourTipsAt,
  productTourUnseenViews,
  productTourWaitsForIt,
  type ProductTourPlace,
  type ProductTourProgress,
  type ProductTourSetupFacts,
  type ProductTourSignpost
} from "@/lib/product-tour";
import { useChatSettled, useClosedForVisit } from "./hooks";
import { readTourPreview, type TourPreview } from "./preview";
import { useAnnouncedProgress } from "./signals";
import { useSignpostsOff } from "./use-signposts-off";
import { useStoredJourney } from "./use-stored-journey";
import { useVisitedPages } from "./use-visited-pages";

export interface TourJourneyInput {
  view: ConsoleView;
  chatOpen: boolean;
  chatWorking: boolean;
  /** Setup as the console last read it, or null until it has. */
  setup: SetupStatus | null;
  /** Goes up each time the person asks Setup to restart the journey. */
  restartRequest: number;
  /** Where a restarted journey begins: a new chat. */
  onRestart: () => void;
  /** The Setup steps the journey will celebrate with its own win card, so Setup's toast can stay quiet for those. */
  onCelebratesChange?: (steps: ReadonlySet<SetupStepId>) => void;
  /** The pages whose own tip the person has not seen yet, for a dot on their sidebar row. */
  onUnseenChange?: (views: ReadonlySet<ConsoleView>) => void;
  /** Somewhere the tips are not for, like an agent's chat: none shows, and being here settles none. */
  paused?: boolean;
}

export interface TourJourney {
  place: ProductTourPlace;
  progress: ProductTourProgress;
  setup: ProductTourSetupFacts;
  /** The current step's tips, if it is on this page. */
  now: ReturnType<typeof productTourTipsAt>;
  /** The current step earns credits and its tip stays until it is really done. */
  waits: boolean;
  /** On a replay, the workspace had already done the current step. */
  alreadyDone: boolean;
  /** Tips closed on this visit to the page. */
  hidden: ReadonlySet<string>;
  /** Closes a tip until the next visit to the page. */
  hideHere: (id: string) => void;
  /** Stores tips as closed, or steps as passed, for good. */
  dismiss: (ids: readonly string[]) => void;
  /** What is up next, for when nothing else is on screen; null for good once the person closed one. */
  signpost: ProductTourSignpost | null;
  /** Its X: no more Up next tips on the sidebar. Each page's own tip still shows there. */
  closeSignpost: () => void;
}

/**
 * Everything the tips need to know about this person's journey: what they have
 * done, what Setup says, which step is current, and what is hidden for now.
 * Null while any of it is still loading, or for someone the journey is not for.
 */
export function useTourJourney({ view, chatOpen, chatWorking, setup: shellSetup, restartRequest, onRestart, onCelebratesChange, onUnseenChange, paused = false }: TourJourneyInput): TourJourney | null {
  const chatSettled = useChatSettled(chatOpen, chatWorking);
  const { user } = useIdentityUser();
  const { orgId } = useIdentityAuth();
  const preview = usePreview();
  // Read for everyone, since anyone can restart the journey from Setup; only a
  // new sign-up, or someone who restarted, is shown anything.
  const key = typeof orgId === "string" && user?.id !== undefined ? `${orgId}:${user.id}:${preview ?? "live"}` : null;

  const { stored: storedJourney, dismiss, restart } = useStoredJourney(key, preview);
  const eligible = preview !== null || productTourEligible(user?.createdAt) || (storedJourney?.round ?? 0) > 0;
  const stored = eligible ? storedJourney : null;
  const setup = useSetupFacts(key, shellSetup, stored !== null);
  const { closed: hidden, close: hideHere, reopenAll } = useClosedForVisit(`${view}:${chatOpen}`);
  const whenShown = useCompleteWhenShown(key);
  const announced = useAnnouncedProgress();

  // Being somewhere can settle a step, like the first chat once a chat is open.
  const loaded = stored !== null;
  useEffect(() => {
    if (loaded && !paused) dismiss(productTourDoneAt({ view, chatOpen }));
  }, [chatOpen, dismiss, loaded, paused, view]);

  // Pages opened this round; while previewing, only until the page reloads.
  const visited = useVisitedPages(preview === null ? key : null, stored?.round ?? 0, view);
  const progress: ProductTourProgress | null = stored === null || setup === null ? null : {
    canManage: stored.canManage,
    dismissed: stored.dismissed,
    setupComplete: setup.complete,
    claimed: setup.claimed,
    completeWhenShown: whenShown.completeSteps,
    replay: preview !== null || stored.round > 0,
    preview: preview !== null,
    doneAgain: announced.done,
    visited
  };
  const place: ProductTourPlace = { view, chatOpen, chatSettled };
  const now = progress === null || paused ? null : productTourTipsAt(place, progress);
  const step = now?.step ?? null;
  const waits = step !== null && progress !== null && productTourWaitsForIt(step, progress.canManage);
  const alreadyDone = step !== null && progress !== null && productTourAlreadyDone(step, progress);
  const { off: signpostsOff, turnOff: closeSignpost } = useSignpostsOff(preview === null ? key : null, stored?.round ?? 0);
  const signpost = progress === null || signpostsOff || paused ? null : productTourSignpost(place, progress);

  // Note what Setup said when the step's tip first showed, so a win card
  // celebrates only work done after that.
  // A step Setup already counts as done is remembered for good as done before,
  // so no reload can ever bring back a card saying its credits were earned.
  const shownSetupStep = now !== null && now.tips.length > 0 ? step?.setupStep : undefined;
  useEffect(() => {
    if (step === null || shownSetupStep === undefined || setup === null) return;
    const complete = setup.complete.has(shownSetupStep);
    whenShown.note(shownSetupStep, complete);
    if (complete) dismiss([productTourPriorId(step)]);
  }, [dismiss, setup, shownSetupStep, step, whenShown]);

  // A step that waits to be done counts as shown as soon as its tip is up, so
  // the win card that follows knows the person was walked through it. It waits
  // until what Setup said at that moment is noted, so a step already complete
  // is never mistaken for one just finished.
  const noted = step?.setupStep === undefined || whenShown.has(step.setupStep);
  const shownIds = waits && noted && now !== null ? now.tips.filter((tip) => !hidden.has(tip.id)).map((tip) => tip.id).join(" ") : "";
  useEffect(() => {
    if (shownIds !== "") dismiss(shownIds.split(" "));
  }, [dismiss, shownIds]);

  // Which Setup steps a win card will celebrate, told to the console only when it changes.
  const celebrates = progress === null ? "" : [...productTourCelebrates(progress)].sort().join(" ");
  useEffect(() => {
    onCelebratesChange?.(new Set(celebrates === "" ? [] : celebrates.split(" ") as SetupStepId[]));
  }, [celebrates, onCelebratesChange]);

  // Which sidebar rows get a dot, told to the console only when it changes.
  const unseen = progress === null ? "" : [...productTourUnseenViews(progress)].sort().join(" ");
  useEffect(() => {
    onUnseenChange?.(new Set(unseen === "" ? [] : unseen.split(" ") as ConsoleView[]));
  }, [onUnseenChange, unseen]);

  // Restarting from Setup: a new round with nothing closed, starting in a new chat.
  const handledRestart = useRef(restartRequest);
  useEffect(() => {
    if (restartRequest === handledRestart.current || storedJourney === null) return;
    handledRestart.current = restartRequest;
    if (!restart()) return;
    whenShown.reset();
    announced.reset();
    reopenAll();
    onRestart();
  }, [announced, onRestart, reopenAll, restart, restartRequest, storedJourney, whenShown]);

  if (progress === null || now === null || setup === null) return null;
  return { place, progress, setup, now, waits, alreadyDone, hidden, hideHere, dismiss, signpost, closeSignpost };
}

/** The local preview, read once the page is in the browser. */
function usePreview(): TourPreview | null {
  const [preview, setPreview] = useState<TourPreview | null>(null);
  useEffect(() => {
    setPreview(readTourPreview());
  }, []);
  return preview;
}

/**
 * What the journey needs from Setup. The console reads Setup only when it
 * needs to, so until it has, this reads it once itself. The console's copy
 * wins as soon as it arrives, because the console refreshes it after each
 * thing that can complete a step.
 */
function useSetupFacts(key: string | null, shellSetup: SetupStatus | null, wanted: boolean): ProductTourSetupFacts | null {
  const [own, setOwn] = useState<{ key: string; setup: SetupStatus } | null>(null);
  const needsOwn = key !== null && wanted && shellSetup === null;
  useEffect(() => {
    if (!needsOwn || key === null) return;
    let active = true;
    void getSetup()
      .then((setup) => {
        if (active) setOwn({ key, setup });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [key, needsOwn]);
  const setup = shellSetup ?? (own !== null && own.key === key ? own.setup : null);
  return useMemo(() => setup === null ? null : productTourSetupFacts(setup), [setup]);
}

/**
 * Whether each step's Setup item was already complete when its tip first
 * showed, for this visit to the console. A win card celebrates only a step
 * finished after that.
 */
function useCompleteWhenShown(key: string | null): {
  /** The steps that were already complete when their tip showed. */
  completeSteps: ReadonlySet<SetupStepId>;
  has: (step: SetupStepId) => boolean;
  note: (step: SetupStepId, complete: boolean) => void;
  reset: () => void;
} {
  const [state, setState] = useState<{ key: string | null; noted: ReadonlyMap<SetupStepId, boolean> }>({ key: null, noted: new Map() });
  const noted = useMemo(() => state.key === key ? state.noted : new Map<SetupStepId, boolean>(), [key, state]);
  return useMemo(() => ({
    completeSteps: new Set([...noted].filter(([, complete]) => complete).map(([step]) => step)),
    has: (step) => noted.has(step),
    note: (step, complete) => {
      if (noted.has(step)) return;
      setState({ key, noted: new Map([...noted, [step, complete]]) });
    },
    reset: () => setState({ key, noted: new Map() })
  }), [key, noted]);
}
