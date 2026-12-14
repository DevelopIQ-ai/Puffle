import type { ConsoleView } from "./console-routes";
import type { SetupStatus, SetupStepId } from "./console-api";
import {
  PRODUCT_TOUR_STEPS,
  type ProductTourCopy,
  type ProductTourHintId,
  type ProductTourStep,
  type ProductTourTip
} from "./product-tour-steps";

export * from "./product-tour-steps";

/**
 * ============================================================================
 * GETTING STARTED: THE RULES
 * ============================================================================
 * Which tip shows, where, and when it is done. The steps themselves, and what
 * each tip says, are in `product-tour-steps.ts`.
 *
 * A new sign-up is shown Puffle a tip at a time, each at the moment it is
 * useful, and nothing has to be finished first. Each tip asks them to do one
 * real thing where it is done. Finishing a step that Setup counts earns its
 * credits, and a win card celebrates it.
 *
 * - A new sign-up starts in a chat, one step at a time: hello, the chat box,
 *   the credits the first message earned, their own ChatGPT plan, then the
 *   computer once a reply is in. Every other page's tip shows the first time
 *   they get there, in any order. Only the first step still to do on a page
 *   shows there.
 * - Every tip with buttons has an X, and closing it is for good. A step with
 *   a win card is otherwise kept until it is really done: using its button
 *   only hides it until the person comes back to that page. A tip with no
 *   buttons, just a line, closes itself once read.
 * - A step already complete when its tip would show is passed over without a
 *   tip or a win.
 * - Setup can restart the journey. Every step then shows again; one the
 *   workspace already finished keeps its buttons, and either one moves on,
 *   since there is nothing left to do there.
 * - Any other step is a note, like the computer or memory, done once its tips
 *   are closed or used.
 * - The tour carries on by itself, in order: wherever the person is, with
 *   nothing else on screen, a tip on the next page's sidebar row says what is
 *   up next, like Up next: Agents, and a dot marks each sidebar row whose page
 *   tip they have not seen. Its X stops these sidebar tips for good; each
 *   page's own tip still shows when the person gets there.
 * - A win card shows only for a step this person was shown and then finished
 *   for real, wherever they are. It is titled with Setup's name for the step,
 *   says the credits Setup gives for it, and suggests a page still to see.
 * - The finale shows on Setup once everything else is done or closed.
 * - A tip points at the first of its targets on screen, by `data-tour`, and
 *   fills `{label}` from that element's `data-tour-label`. A target with no
 *   anchor is a card in the corner instead, used when nothing else the tip
 *   points at is on screen, like Agents' tip on Agents with no agents yet.
 * - One tip at a time, each after a calm pause: a step with two tips on its
 *   page shows the second once the first is closed or used.
 * - Closed tips and passed steps are stored per member and workspace
 *   (`/api/tour`), by id, so renaming an id shows that tip again to everyone
 *   who closed it. A restart stores `restart-<round>`, and the round's own
 *   ids are stored as `<round>:<id>`, so the earlier rounds are kept as they
 *   were.
 * ============================================================================
 */

/**
 * Accounts created on or after this moment are new sign-ups. Everyone who was
 * already using Puffle when the tips shipped keeps the console as it was.
 */
export const PRODUCT_TOUR_SIGNUPS_SINCE = Date.UTC(2026, 8, 30);

const TIP_IDS: ReadonlySet<string> = new Set(PRODUCT_TOUR_STEPS.flatMap((step) => step.tips.map((tip) => tip.id)));

/**
 * What is stored once a person gets past a step, by closing its tip or by
 * doing it where the console can see it, like opening their first chat: its
 * first tip's id, marked passed.
 */
export function productTourPassedId(step: ProductTourStep): ProductTourHintId {
  return `${step.tips[0]!.id}-passed`;
}

/**
 * What is stored when a step's tip shows and Setup already counts the step as
 * done: its first tip's id, marked prior. Its credits were earned before, so
 * the journey never celebrates it again this round, even after a reload.
 */
export function productTourPriorId(step: ProductTourStep): ProductTourHintId {
  return `${step.tips[0]!.id}-prior`;
}

const HINT_IDS: ReadonlySet<string> = new Set([
  ...TIP_IDS,
  ...PRODUCT_TOUR_STEPS.filter((step) => step.setupStep !== undefined).map(productTourPassedId),
  ...PRODUCT_TOUR_STEPS.filter((step) => step.setupStep !== undefined).map(productTourPriorId)
]);

/** The most rounds a person can restart the journey for; more is not a person. */
const MAX_ROUND = 999;
const RESTART = /^restart-([1-9]\d{0,2})$/u;
const IN_ROUND = /^([1-9]\d{0,2}):(.+)$/u;

/** What is stored when a person restarts the journey, starting this round. */
export function productTourRestartId(round: number): string {
  return `restart-${round}`;
}

/** Whether a value is something the console may store for a person's journey. */
export function isProductTourHintId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (HINT_IDS.has(value) || RESTART.test(value)) return true;
  const inRound = IN_ROUND.exec(value);
  return inRound !== null && HINT_IDS.has(inRound[2]!);
}

/**
 * The round a person is on, from what is stored for them, and what they have
 * closed or passed in it. Round 0 is the journey as a new sign-up; each
 * restart starts the next round with nothing closed.
 */
export function productTourRound(stored: readonly string[]): { round: number; dismissed: Set<string> } {
  let round = 0;
  for (const id of stored) {
    const restart = RESTART.exec(id);
    if (restart !== null) round = Math.max(round, Number(restart[1]));
  }
  const dismissed = new Set<string>();
  for (const id of stored) {
    if (RESTART.test(id)) continue;
    const inRound = IN_ROUND.exec(id);
    if (round === 0 ? inRound === null : inRound !== null && Number(inRound[1]) === round) dismissed.add(inRound === null ? id : inRound[2]!);
  }
  return { round, dismissed };
}

/** The ids to store for this round. */
export function productTourStoredIds(ids: readonly string[], round: number): string[] {
  return round === 0 ? [...ids] : ids.map((id) => `${round}:${id}`);
}

/** The round a restart starts, or null once a person has restarted as often as a person would. */
export function productTourNextRound(round: number): number | null {
  return round >= MAX_ROUND ? null : round + 1;
}

/** New sign-ups get tips; an account from before they shipped does not. */
export function productTourEligible(createdAt: Date | number | null | undefined): boolean {
  if (createdAt === null || createdAt === undefined) return false;
  const time = typeof createdAt === "number" ? createdAt : createdAt.getTime();
  return Number.isFinite(time) && time >= PRODUCT_TOUR_SIGNUPS_SINCE;
}

/** Every step this person takes, in order. */
export function productTourStepsFor(canManage: boolean): ProductTourStep[] {
  return PRODUCT_TOUR_STEPS.filter((step) => step.audience === "everyone" || canManage);
}

export interface ProductTourProgress {
  canManage: boolean;
  /** Tips and cards this person has been shown or closed, and the steps they got past. */
  dismissed: ReadonlySet<string>;
  /** Setup steps complete in this workspace. */
  setupComplete: ReadonlySet<SetupStepId>;
  /**
   * Setup steps that were already complete when their tip was first shown. A
   * win card celebrates only a step finished after that, never one that was
   * done before the person got to it.
   */
  completeWhenShown?: ReadonlySet<SetupStepId>;
  /**
   * After a restart, or while previewing: every step shows again, even one
   * the workspace has already finished, so the whole journey can be walked.
   */
  replay?: boolean;
  /**
   * Local development only: the journey is walked again and again, so a step
   * done again, like sending a message, earns its win card each time.
   */
  preview?: boolean;
  /**
   * Setup steps the person did again on this visit, as the console announced
   * them. Setup only says a step was done at some point, so this is what lets
   * a replay move on once the person does it again.
   */
  doneAgain?: ReadonlySet<SetupStepId>;
  /** Pages the person has opened: Up next moves past them, and their sidebar dots go. */
  visited?: ReadonlySet<ConsoleView>;
  /** Setup steps whose credits have already been claimed: never celebrated again. */
  claimed?: ReadonlySet<SetupStepId>;
}

/** Whether finishing this step counts in Setup for this person. */
function countsInSetup(step: ProductTourStep, canManage: boolean): boolean {
  return step.setupStep !== undefined && (canManage || step.membersEarn === true);
}

function tipsClosed(step: ProductTourStep, dismissed: ReadonlySet<string>): boolean {
  return step.tips.every((tip) => dismissed.has(tip.id));
}

/**
 * Whether this person finished a step they were walked through, which is what
 * a win card celebrates, and its "You earned" line. A win card is only ever
 * words: credits are granted by Setup's own claim, once per workspace and
 * step, whatever the journey shows. Even so, the journey never tells someone
 * they earned credits twice: not for a step already done when its tip showed,
 * remembered for good so a reload cannot forget it, and not for a step whose
 * credits were already claimed.
 */
function achieved(step: ProductTourStep, progress: ProductTourProgress): boolean {
  if (!countsInSetup(step, progress.canManage)) return false;
  const shown = step.tips.some((tip) => progress.dismissed.has(tip.id));
  if (!shown) return false;
  // Local development only: the journey is walked again and again.
  if (progress.preview === true && step.repeatable === true) return progress.dismissed.has(productTourPassedId(step));
  if (progress.preview === true && progress.doneAgain?.has(step.setupStep!) === true) return true;
  if (progress.preview !== true) {
    if (progress.dismissed.has(productTourPriorId(step))) return false;
    if (progress.claimed?.has(step.setupStep!) === true) return false;
  }
  return progress.setupComplete.has(step.setupStep!) && progress.completeWhenShown?.has(step.setupStep!) !== true;
}

function stepById(id: string): ProductTourStep | undefined {
  return PRODUCT_TOUR_STEPS.find((step) => step.id === id);
}

/** The Setup step a win card celebrates, so the card can use Setup's own name and reward for it. */
export function productTourWinSetupStep(win: ProductTourStep): SetupStepId | undefined {
  return win.celebrates === undefined ? undefined : stepById(win.celebrates)?.setupStep;
}

/**
 * Whether a step waits for the real thing: one this person earns credits for,
 * with a win card to celebrate it. Any other step is a note, done once read.
 */
export function productTourWaitsForIt(step: ProductTourStep, canManage: boolean): boolean {
  return countsInSetup(step, canManage)
    && PRODUCT_TOUR_STEPS.some((other) => other.celebrates === step.id && (other.audience === "everyone" || canManage));
}

/**
 * A step that waits for the real thing is done when Setup says so or the
 * person got past it; a note is done when its tips are closed or used. A win is
 * done once closed, or when there is nothing for it to celebrate.
 */
export function productTourStepDone(step: ProductTourStep, progress: ProductTourProgress): boolean {
  if (step.celebrates !== undefined) {
    if (progress.dismissed.has(step.tips[0]!.id)) return true;
    const celebrated = stepById(step.celebrates);
    return celebrated === undefined || !achieved(celebrated, progress);
  }
  // What it points at exists only once its Setup step is complete.
  if (step.requiresSetup !== undefined && !progress.setupComplete.has(step.requiresSetup)) return true;
  if (productTourWaitsForIt(step, progress.canManage)) {
    if (progress.dismissed.has(productTourPassedId(step))) return true;
    // On a replay, a step already complete in Setup still has its turn, as a
    // note with Next; one finished after its tip showed is done as usual.
    if (progress.replay !== true) return progress.setupComplete.has(step.setupStep!);
    // A replay counts it once it is finished after its tip showed, or done
    // again as the console announced; the latter earns no new win.
    return achieved(step, progress) || progress.doneAgain?.has(step.setupStep!) === true;
  }
  return tipsClosed(step, progress.dismissed);
}

/**
 * On a replay, a step the workspace had already finished before its tip
 * showed. There is nothing left to do there, so either of its buttons moves
 * on, and one without buttons offers Next.
 */
export function productTourAlreadyDone(step: ProductTourStep, progress: ProductTourProgress): boolean {
  return progress.replay === true
    && progress.doneAgain?.has(step.setupStep!) !== true
    && step.repeatable !== true
    && productTourWaitsForIt(step, progress.canManage)
    && progress.setupComplete.has(step.setupStep!)
    && !achieved(step, progress);
}

/**
 * Whether a step has a page of its own to suggest, like Agents: not one that
 * happens in a chat, which comes by itself, a win, or the end of the tour.
 */
function hasPageOfItsOwn(step: ProductTourStep): boolean {
  return step.view !== undefined && step.view !== "chats" && step.celebrates === undefined && step.last !== true;
}

/** The page a win card suggests next: the first one after it still to do. */
export function productTourUpNext(step: ProductTourStep, progress: ProductTourProgress): ProductTourStep | null {
  const steps = productTourStepsFor(progress.canManage);
  return steps.slice(steps.indexOf(step) + 1).find((other) => hasPageOfItsOwn(other) && !productTourStepDone(other, progress)) ?? null;
}

/** Whether the person has seen a step's tip, or has no need to: one is stored, or the step is done. */
function seen(step: ProductTourStep, progress: ProductTourProgress): boolean {
  const opened = step.onVisit === true && step.view !== undefined && progress.visited?.has(step.view) === true;
  return opened || step.tips.some((tip) => progress.dismissed.has(tip.id)) || productTourStepDone(step, progress);
}

export interface ProductTourPlace {
  view: ConsoleView;
  /** Whether a chat with a session is open, rather than a new chat. */
  chatOpen: boolean;
  /** Whether the open chat's reply has landed and a moment has passed since. */
  chatSettled?: boolean;
}

/** Whether a step shows on the page on screen. A win card shows anywhere. */
export function productTourStepIsHere(step: ProductTourStep, place: ProductTourPlace): boolean {
  if (step.view === undefined) return true;
  if (step.view !== place.view) return false;
  if (step.chat !== undefined && (step.chat === "open") !== place.chatOpen) return false;
  if (step.chatState === "settled") return place.chatSettled === true;
  return true;
}

/**
 * The tips to draw now. A win card shows wherever the person is, as soon as
 * what it celebrates is done. Otherwise, the first step still to do whose
 * place this is: a page's own tip, the first chat on a new chat, the computer
 * once a reply is in.
 */
export function productTourTipsAt(place: ProductTourPlace, progress: ProductTourProgress): {
  step: ProductTourStep | null;
  tips: ProductTourTip[];
  upNext: ProductTourStep | null;
} {
  const steps = productTourStepsFor(progress.canManage);
  const todo = steps.filter((candidate) => !productTourStepDone(candidate, progress));
  const step = todo.find((candidate) => candidate.celebrates !== undefined)
    ?? todo.find((candidate) =>
      candidate.celebrates === undefined
      && productTourStepIsHere(candidate, place)
      && (candidate.last !== true || todo.length === 1)
    ) ?? null;
  if (step === null) return { step: null, tips: [], upNext: null };
  // A step that waits for the real thing keeps its tips until it is done or
  // closed; the console hides one used on this visit to the page.
  const tips = productTourWaitsForIt(step, progress.canManage)
    ? step.tips
    : step.tips.filter((tip) => !progress.dismissed.has(tip.id));
  return { step, tips: tips.slice(0, 2), upNext: productTourUpNext(step, progress) };
}

/** What each page is called in the console, for the tip that points the way there. */
const PAGE_NAMES: Partial<Record<ConsoleView, string>> = {
  chats: "Chat",
  automations: "Agents",
  connections: "Plugins",
  drives: "Drives",
  skills: "Skills",
  instructions: "Instructions",
  memory: "Memory",
  organization: "Organization",
  members: "Members",
  setup: "Puffle setup",
  models: "Models"
};

/** What a page is called in the console, like Agents for the automations view. */
export function productTourPageName(view: ConsoleView): string {
  return PAGE_NAMES[view] ?? view;
}

/** The pages with a row in the sidebar, which a signpost can point at. */
const SIDEBAR_PAGES: ReadonlySet<ConsoleView> = new Set(["chats", "automations", "connections", "drives", "setup"]);

export interface ProductTourSignpost {
  step: ProductTourStep;
  view: ConsoleView;
  /** A stable id for this signpost. */
  id: string;
  /** The sidebar row to point at, or null for a card in the corner. */
  anchor: string | null;
  title: string;
  body: string;
  /** The button that opens the page. */
  action: string;
}

/**
 * What is up next, wherever the person is and nothing else is on screen: the
 * first step, in order, still to do and not seen yet, pointed at on its
 * sidebar row, like Up next: Agents, or a card in the corner for a page with
 * no row or a step that asks for one, like Plugins. Never the page on screen,
 * and never a step that happens in a chat with a reply, which comes by itself.
 * Until every chat step is behind the person, it only ever points back to the
 * chat.
 */
export function productTourSignpost(place: ProductTourPlace, progress: ProductTourProgress): ProductTourSignpost | null {
  const steps = productTourStepsFor(progress.canManage);
  // Other features wait until the chat has said everything it has to say.
  const chatFinished = steps.every((step) => !inTheChat(step) || chatStepFinished(step, progress));
  const step = steps.find((candidate) =>
    (chatFinished || candidate.view === "chats")
    && candidate.view !== undefined
    && candidate.upNext !== undefined
    && candidate.celebrates === undefined
    && candidate.last !== true
    && candidate.chat !== "open"
    && candidate.view !== place.view
    && !seen(candidate, progress)
  );
  if (step === undefined) return null;
  const view = step.view!;
  const name = productTourPageName(view);
  const line = step.upNext!;
  return {
    step,
    view,
    id: signpostId(step),
    anchor: SIDEBAR_PAGES.has(view) && step.upNextInCorner !== true ? `nav-${view}` : null,
    title: `Up next: ${name}`,
    body: `${line[0]!.toUpperCase()}${line.slice(1)}.`,
    action: `Open ${name}`
  };
}

/** Whether a step is part of the chat a new sign-up starts in, or a win for one. */
function inTheChat(step: ProductTourStep): boolean {
  const view = step.celebrates === undefined ? step.view : stepById(step.celebrates)?.view;
  return view === "chats";
}

/**
 * Whether a chat step is really behind the person. One still waiting for Setup
 * to count the chat, like the plan tip, is not: it has yet to come.
 */
function chatStepFinished(step: ProductTourStep, progress: ProductTourProgress): boolean {
  const waitingOnSetup = step.requiresSetup !== undefined && !progress.setupComplete.has(step.requiresSetup);
  return !waitingOnSetup && productTourStepDone(step, progress);
}

function signpostId(step: ProductTourStep): string {
  return `signpost-${step.id}`;
}

/** The pages whose own tip the person has not seen yet, for a dot on their sidebar row. */
export function productTourUnseenViews(progress: ProductTourProgress): ReadonlySet<ConsoleView> {
  return new Set(productTourStepsFor(progress.canManage)
    .filter((step) => step.onVisit === true && !seen(step, progress))
    .map((step) => step.view!));
}

/**
 * The Setup steps the journey celebrates with its own win card once they are
 * complete: those whose tip this person was shown and did not skip. Setup's
 * own completion toast stays quiet for these, and only these, so a step
 * finished some other way, like an agent made from a chat, is still announced.
 */
export function productTourCelebrates(progress: ProductTourProgress): ReadonlySet<SetupStepId> {
  return new Set(productTourStepsFor(progress.canManage)
    .filter((step) =>
      productTourWaitsForIt(step, progress.canManage)
      && step.tips.some((tip) => progress.dismissed.has(tip.id))
      && !progress.dismissed.has(productTourPassedId(step))
    )
    .map((step) => step.setupStep!));
}

/**
 * What being somewhere settles: once a chat is open, the person has started
 * their first one, whether or not they read how. That finishes the first-chat
 * step without waiting for Setup to catch up, and its win still follows once
 * Setup counts the chat.
 */
export function productTourDoneAt(place: ProductTourPlace): ProductTourHintId[] {
  return place.view === "chats" && place.chatOpen ? ["welcome", "first-chat", "first-chat-passed"] : [];
}

/**
 * The words for one target, for this role, with `{label}` filled from the
 * element it points at. A missing label reads as "this" rather than a blank.
 */
export function productTourCopy(copy: ProductTourCopy, canManage: boolean, label?: string | null): string {
  const text = typeof copy === "string" ? copy : canManage ? copy.admin : copy.member;
  const name = label?.trim();
  return text.replaceAll("{label}", name !== undefined && name.length > 0 ? name : "this");
}

/**
 * A win card's line: the credits the step earned, as Setup says them, then
 * either what all of setup is worth (the first win) or what comes next.
 */
export function productTourWinBody(
  canManage: boolean,
  upNext: ProductTourStep | null,
  options: {
    /** What this step earned, like "$1"; null for a step with no reward. */
    reward?: string | null;
    /** For the first win: what finishing all of setup is worth, like "$10"; null when unknown. */
    setupTotal?: string | null;
  } = {}
): string {
  const reward = options.reward === undefined ? "$5" : options.reward;
  const earned = reward === null ? null : canManage ? `You earned ${reward} in free credits.` : `Your workspace earned ${reward} in free credits.`;
  const then = options.setupTotal !== undefined
    ? options.setupTotal === null ? "Finish setup to earn more." : `Finish setup to earn up to ${options.setupTotal}.`
    : upNext?.upNext === undefined ? null : `Up next: ${upNext.upNext}.`;
  return [earned, then].filter((line) => line !== null).join(" ");
}

/** An amount as a win card says it: "$50.00" reads as "$50". */
export function productTourRewardTotal(total: string | null | undefined): string | null {
  return total === null || total === undefined || total.length === 0 ? null : total.replace(/\.00$/u, "");
}

/** What the journey needs from Setup: what is complete, each step's name and reward, and what all of it is worth. */
export interface ProductTourSetupFacts {
  complete: ReadonlySet<SetupStepId>;
  /** The steps whose credits have already been claimed. */
  claimed: ReadonlySet<SetupStepId>;
  steps: ReadonlyMap<SetupStepId, { title: string; reward: string | null }>;
  /** What finishing all of setup is worth, like "$10"; null when Setup does not say. */
  total: string | null;
}

/** Reads what the journey needs from one copy of Setup, so every part of it agrees. */
export function productTourSetupFacts(setup: SetupStatus): ProductTourSetupFacts {
  const steps = setup.groups.flatMap((group) => group.steps);
  return {
    complete: new Set(steps.filter((step) => step.complete).map((step) => step.id)),
    claimed: new Set(steps.filter((step) => step.claimed).map((step) => step.id)),
    steps: new Map(steps.map((step) => [step.id, { title: step.title, reward: productTourRewardTotal(step.reward?.label) }])),
    total: productTourRewardTotal(setup.rewardSummary?.total)
  };
}
