import type { SetupConnectionIntent } from "@/lib/console-api";
import type { ConsoleView } from "@/lib/console-routes";
import { productTourPageName, productTourPassedId, type ProductTourStep, type ProductTourTip } from "@/lib/product-tour";
import { pressTarget } from "./page";

/** A tip's buttons, ready to click. An arrow marks the one that opens another page. */
export interface TipButtons {
  primary?: { label: string; opensPage: boolean; run: () => void };
  secondary?: { label: string; run: () => void };
  /** The X: closes the tip for good. Shown only on a tip with a button to press. */
  dismiss?: () => void;
}

/** Whether a tip has anything to press; one without is a hint. */
export function hasButtons(buttons: TipButtons): boolean {
  return buttons.primary !== undefined || buttons.secondary !== undefined;
}

/** What to store once a person gets past a step: all its tips, and the step itself. */
function passedIds(step: ProductTourStep): string[] {
  return [...step.tips.map((each) => each.id), productTourPassedId(step)];
}

/** What a tip's buttons need to know about where they are and what they can do. */
export interface TipButtonContext {
  step: ProductTourStep;
  tip: ProductTourTip;
  /** The step a win card sends the person on to. */
  upNext: ProductTourStep | null;
  /** The page on screen. */
  view: ConsoleView;
  /** The step earns credits and its tip stays until it is really done. */
  waits: boolean;
  /** On a replay, the workspace had already done this step. */
  alreadyDone: boolean;
  /** Closes this tip. */
  close: () => void;
  /** Stores these ids, which moves the journey on. */
  moveOn: (ids: readonly string[]) => void;
  navigate: (view: ConsoleView, intent?: SetupConnectionIntent) => void;
}

/**
 * The buttons a tip gets, each with an X that closes it for good:
 * - A win card: one button to a page still to see, like Open Agents, or
 *   Continue when that is this page. In a chat, Got it, so a win never takes
 *   the person away from what they are doing.
 * - A step that waits to be done: its own action, like Connect Linear, which
 *   leaves the tip up until the step is really done. Its X passes the step.
 * - The same step on a replay that finds it already done: the same button
 *   moves on, and Next when it has no action. An action for a step that
 *   announces when it is done only opens the place, and the step moves on
 *   once it is really done.
 * - A note: its action if it has one, like Got it, and otherwise Got it.
 * - A step with nothing to press, like the chat box tip, gets no X either:
 *   it closes itself once read.
 */
export function tipButtons({ step, tip, upNext, view, waits, alreadyDone, close, moveOn, navigate }: TipButtonContext): TipButtons {
  const go = (label: string, target?: ConsoleView, intent?: SetupConnectionIntent) => {
    const opens = target !== undefined && target !== view ? target : undefined;
    return {
      label,
      opensPage: opens !== undefined,
      run: () => {
        close();
        if (opens !== undefined) navigate(opens, intent);
      }
    };
  };

  // The X is for good: a step that waits to be done is passed, anything else closed.
  const passed = passedIds(step);
  const dismiss = () => moveOn(waits || alreadyDone ? passed : [tip.id]);
  const secondary = tip.skipLabel === undefined ? undefined : { label: tip.skipLabel, run: () => moveOn(passed) };

  if (step.celebrates !== undefined) {
    if (upNext === null || upNext.view === undefined || view === "chats") return { primary: go("Got it"), dismiss };
    return { primary: go(upNext.view !== view ? `Open ${productTourPageName(upNext.view)}` : "Continue", upNext.view), dismiss };
  }

  // Doing the step for the person is only for a step that waits to be done.
  const action = tip.action?.use === true && !waits ? undefined : tip.action;
  const doIt = action === undefined ? undefined : action.use === true
    // The tip goes first, then the control is pressed once it has, so the dialog or menu it opens is left alone.
    ? { label: action.label, opensPage: false, run: () => { close(); window.requestAnimationFrame(() => pressTarget(tip.targets)); } }
    : go(action.label, action.view, action.intent);

  if (alreadyDone) {
    return {
      primary: doIt === undefined
        ? { label: "Next", opensPage: false, run: () => moveOn(passed) }
        : step.announcesDone === true ? doIt : { ...doIt, run: () => { doIt.run(); moveOn(passed); } },
      dismiss,
      secondary
    };
  }
  if (waits) return { primary: doIt, dismiss, secondary };
  return { primary: doIt ?? { label: "Got it", opensPage: false, run: close }, dismiss, secondary };
}
