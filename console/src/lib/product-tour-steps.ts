import type { ConsoleView } from "./console-routes";
import type { SetupConnectionIntent, SetupStepId } from "./console-api";
import { SETUP_CREDITS } from "./edition-flags";

/**
 * ============================================================================
 * GETTING STARTED: THE STEPS
 * ============================================================================
 * Every step of the journey, and what each tip says. Each step shows at its
 * own place, in any order; the order here is the order nudges and win cards
 * suggest them in. The rules that decide what shows when are in
 * `product-tour.ts`; nothing here needs to know them.
 *
 * To add a step:
 * 1. Add its tip ids to `ProductTourTipId`.
 * 2. Add the step to `PRODUCT_TOUR_STEPS` where it belongs in the order.
 *    `view` is the page it happens on; `setupStep` is the Setup item that
 *    finishing it completes, if any.
 * 3. Put `data-tour="<anchor>"` on the control each target points at.
 * 4. If finishing it earns credits, follow it with `win(...)`.
 * ============================================================================
 */

export type ProductTourTipId =
  | "welcome"
  | "first-chat"
  | "computer"
  | "model"
  | "first-chat-win"
  | "model-win"
  | "automations"
  | "plugins"
  | "plugins-win"
  | "instructions"
  | "instructions-win"
  | "drives"
  | "drives-win"
  | "skills"
  | "skills-win"
  | "memory"
  | "setup"
  | "finale";

/**
 * What is stored for a person: a tip they were shown or closed, a step they
 * got past, or one that was already done when its tip showed.
 */
export type ProductTourHintId =
  | ProductTourTipId
  | `${ProductTourTipId}-passed`
  | `${ProductTourTipId}-prior`;

/** Using Puffle is for everyone; setting up the workspace is for admins. */
export type ProductTourAudience = "everyone" | "admin";

/** The motion graphics a tip can open with. The `-story` ones are experiments, see `story-kit.tsx`. */
export type ProductTourAnimation = "welcome" | "welcome-story" | "computer" | "computer-story" | "agents-story" | "plugins-story" | "skills" | "skills-story";

/** One line for everyone, or separate lines for an admin and a member. */
export type ProductTourCopy = string | { admin: string; member: string };

export interface ProductTourTarget {
  /**
   * The `data-tour` value to point at, or null for a card in the corner, which
   * a tip shows only when nothing else it points at is on screen.
   */
  anchor: string | null;
  /** Point at where a text box is typed in, below its placeholder, rather than its middle. */
  firstLine?: boolean;
  /**
   * A stand-in for the control the tip is about, when that control is not on
   * screen: clicking it, like typing in the chat box, is not using the tip.
   */
  standIn?: boolean;
  /** False leaves the target without its outline, like the chat box, which has its own. */
  outline?: boolean;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** `{label}` is replaced by the target's `data-tour-label`. */
  title: ProductTourCopy;
  body: ProductTourCopy;
  animation?: ProductTourAnimation;
}

/** A tip's main button: it closes the tip and, with a view, opens that page. */
export interface ProductTourAction {
  /** `{label}` is replaced by the target's `data-tour-label`. */
  label: string;
  /**
   * Does the step for the person: presses the control the tip points at, or
   * puts the cursor in its text box. Only on a step that waits to be done.
   */
  use?: boolean;
  view?: ConsoleView;
  /** Opens the page on a particular flow, like connecting a model account. */
  intent?: SetupConnectionIntent;
}

export interface ProductTourTip {
  id: ProductTourTipId;
  /** Where it points, first on screen wins. */
  targets: readonly ProductTourTarget[];
  /** The main button. Without one, a step that waits to be done is finished by doing it, and a note gets Got it. */
  action?: ProductTourAction;
  /** An explicit alternative that passes this step without opening its action. */
  skipLabel?: string;
  /** Examples the text box it points at types out in its placeholder, one after another. */
  placeholders?: readonly string[];
  /** A big finish: confetti from every corner of the screen as the card lands. */
  celebration?: "corners";
  /**
   * Shown once, wherever it shows first: leaving it up counts as read, as
   * closing it does, so it never comes back.
   */
  once?: boolean;
}

export interface ProductTourStep {
  id: string;
  audience: ProductTourAudience;
  /** The page it happens on. A win card, with no page, shows wherever the person is. */
  view?: ConsoleView;
  chat?: "home" | "open";
  /** Shown only once the open chat's reply has settled. */
  chatState?: "settled";
  /** The Setup step that finishing this step completes, and whose credits it earns. */
  setupStep?: SetupStepId;
  /** Whether Setup counts a member finishing it; otherwise it counts for admins only. */
  membersEarn?: boolean;
  /**
   * Something a person can always do again, like sending a message. On a
   * replay its tip still waits for them to do it, rather than counting as done.
   */
  repeatable?: boolean;
  /**
   * The console announces when this step is done again (`announceTourProgress`),
   * like saving instructions. On a replay, its action then only opens the
   * place to do it, and the step moves on once it is really done.
   */
  announcesDone?: boolean;
  /**
   * A page's own tip, shown the first time the person gets to its page. Until
   * then its sidebar row has a dot, and a nudge can suggest it.
   */
  onVisit?: boolean;
  /** Shows only once every other step is done or closed: the end of the tour. */
  last?: boolean;
  /** How a nudge or a win card suggests this step: "Up next: ...". */
  upNext?: string;
  /** Up next shows as a card in the bottom right corner, rather than on the page's sidebar row. */
  upNextInCorner?: boolean;
  /** For a win card: the step it celebrates. */
  celebrates?: string;
  /** The first win: it says what finishing all of setup is worth, rather than what is up next. */
  introducesCredits?: boolean;
  /** Shown only once this Setup step is complete, since what it points at exists only then; otherwise passed over. */
  requiresSetup?: SetupStepId;
  tips: readonly ProductTourTip[];
}

/**
 * A win card: confetti once a step that earns credits is really done. Its
 * title is Setup's own name for that step and its line the credits Setup gives
 * for it, both filled in by the console, so neither is written here.
 */
function win(
  id: ProductTourTipId,
  celebrates: string,
  audience: ProductTourAudience = "admin",
  options: { introducesCredits?: boolean } = {}
): ProductTourStep {
  return { id, audience, celebrates, ...options, tips: [{ id, targets: [{ anchor: null, title: "", body: "" }] }] };
}

export const PRODUCT_TOUR_STEPS: readonly ProductTourStep[] = [
  {
    id: "welcome",
    audience: "everyone",
    view: "chats",
    chat: "home",
    tips: [{
      id: "welcome",
      // Experiment: the ten-second story. Set back to "welcome" for the original graphic.
      targets: [{ anchor: null, title: "Welcome to Puffle", body: "It does the work for you, start to finish.", animation: "welcome-story" }],
      action: { label: "Let's start" }
    }]
  },
  {
    id: "first-chat",
    audience: "everyone",
    view: "chats",
    chat: "home",
    setupStep: "first-chat",
    membersEarn: true,
    repeatable: true,
    upNext: "ask me to do something for you",
    tips: [{
      id: "first-chat",
      targets: [{
        anchor: "composer",
        firstLine: true,
        outline: false,
        side: "bottom",
        align: "start",
        title: "Ask me anything",
        body: "Research, plans, reports. Type a task and I'll do the work."
      }],
      placeholders: [
        "Research our top 3 competitors and compare their pricing",
        "Plan a 3-day team offsite in Lisbon",
        "Find 5 industry events this quarter worth attending"
      ]
    }]
  },
  // As soon as the message is sent: the credits it earned, and what all of setup is worth.
  win("first-chat-win", "first-chat", "everyone", { introducesCredits: true }),
  // Then, in the same chat: Puffle can run on the person's AI subscription.
  {
    id: "model",
    audience: "everyone",
    view: "chats",
    chat: "open",
    setupStep: "custom-model",
    membersEarn: true,
    // After the credits card, which waits for Setup to count the chat.
    requiresSetup: "first-chat",
    upNext: "choose Puffle or your AI subscription",
    tips: [{
      id: "model",
      // The model picker, or the chat box where a chat shows no picker.
      targets: ["model-picker", "composer"].map((anchor) => ({
        anchor,
        outline: anchor === "model-picker",
        standIn: anchor === "composer",
        side: "top" as const,
        align: "start" as const,
        title: "Already paying for AI?",
        body: "You can use that subscription in Puffle."
      })),
      action: { label: "Connect", view: "models", intent: "model-account" },
      skipLabel: "Use Puffle instead"
    }]
  },
  win("model-win", "model", "everyone"),
  // Then, once the reply is in: the computer Puffle works on.
  {
    id: "computer",
    audience: "everyone",
    view: "chats",
    chat: "open",
    chatState: "settled",
    // After the credits card and the plan tip, which wait for Setup to count the chat.
    requiresSetup: "first-chat",
    upNext: "see the computer I work on",
    tips: [{
      id: "computer",
      targets: [{
        anchor: "computer",
        side: "bottom",
        align: "end",
        title: "My own computer",
        body: "I have a private computer in the cloud where I browse the web, open files and use apps. Open it to watch me work.",
        // Experiment: the computer story. Set back to "computer" for the original graphic.
        animation: "computer-story"
      }],
      action: { label: "Got it" }
    }]
  },
  // Agents are made from a chat: New agent opens one that asks what the agent
  // should do. With no agents yet, Agents is that chat, so the tip is a card in
  // the corner there. Either way it shows once.
  {
    id: "automations",
    audience: "everyone",
    view: "automations",
    onVisit: true,
    upNext: "put work on autopilot",
    tips: [{
      id: "automations",
      targets: ([
        { anchor: "automations-new", side: "bottom", align: "end" },
        { anchor: null }
      ] as const).map((place) => ({
        ...place,
        title: "Put work on autopilot",
        body: "Tell me in a chat what the agent should do and when. I'll set it up and run it every time.",
        animation: "agents-story" as const
      })),
      once: true
    }]
  },
  {
    id: "plugins",
    audience: "everyone",
    view: "connections",
    onVisit: true,
    setupStep: "workspace-service",
    upNext: "connect your tools so I can work in your apps",
    upNextInCorner: true,
    tips: [{
      id: "plugins",
      // Linear first, then another everyday app like Gmail or Notion, then any app.
      // Slack is left out: onboarding already connects it.
      targets: ["plugin-connect-linear", "plugin-connect-everyday", "plugin-connect"].map((anchor) => ({
        anchor,
        side: "bottom" as const,
        align: "end" as const,
        title: "Start with {label}",
        body: {
          admin: "Connect it once and I can work in it for you.",
          member: "Connect your own {label} account and I can work in it for you."
        },
        // Experiment: the plugins story. Remove this line for no graphic.
        animation: "plugins-story" as const
      })),
      action: { label: "Connect {label}", use: true }
    }]
  },
  win("plugins-win", "plugins"),
  {
    id: "drives",
    audience: "admin",
    view: "drives",
    onVisit: true,
    setupStep: "drives-doc",
    upNext: "add your team's documents so I can use them in your chats",
    tips: [{
      id: "drives",
      targets: [{
        anchor: "drives-new",
        side: "bottom",
        align: "end",
        title: "Add your documents",
        body: "Upload price lists, policies or FAQs, and I'll refer to them when I answer in your chats."
      }],
      action: { label: "Add your docs", use: true }
    }]
  },
  win("drives-win", "drives"),
  {
    id: "skills",
    audience: "everyone",
    view: "skills",
    onVisit: true,
    setupStep: "workspace-skill",
    announcesDone: true,
    upNext: "save a playbook",
    tips: [{
      id: "skills",
      targets: [
        {
          anchor: "skills-create",
          side: "bottom",
          align: "center",
          title: "Save a playbook",
          body: "Write the steps once, like onboarding a client. Use it anywhere by typing /.",
          // Experiment: the skills story. Set back to "skills" for the original graphic.
          animation: "skills-story"
        },
        // Once skills exist, the page creates one from its Add menu instead.
        {
          anchor: "skills-add",
          side: "bottom",
          align: "end",
          title: "Save a playbook",
          body: "Write the steps once, like onboarding a client. Use it anywhere by typing /.",
          animation: "skills-story"
        },
        // Someone who cannot add skills learns how to use the ones there are.
        {
          anchor: "skill-card",
          side: "bottom",
          align: "start",
          title: "Use {label} in any chat",
          body: "Type / in a chat and pick it. I follow its steps every time.",
          animation: "skills-story"
        },
        {
          anchor: "skills-empty",
          side: "bottom",
          align: "center",
          title: "Playbooks show up here",
          body: "When your admin saves one, use it in any chat by typing /."
        }
      ],
      action: { label: "Create a playbook", use: true }
    }]
  },
  win("skills-win", "skills"),
  {
    id: "instructions",
    audience: "admin",
    view: "instructions",
    onVisit: true,
    setupStep: "workspace-instructions",
    announcesDone: true,
    upNext: "set the guidelines I follow in every chat",
    tips: [{
      id: "instructions",
      targets: [{
        anchor: "instructions-editor",
        firstLine: true,
        side: "bottom",
        align: "start",
        title: "Tell me how you work",
        body: "Your tone, your rules, what matters most. I follow them in every chat."
      }],
      action: { label: "Write instructions", use: true }
    }]
  },
  win("instructions-win", "instructions"),
  {
    id: "memory",
    audience: "admin",
    view: "memory",
    onVisit: true,
    setupStep: "workspace-memory",
    upNext: "review what I've learned about your work",
    tips: [{
      id: "memory",
      targets: [{
        anchor: "memory-header",
        side: "right",
        align: "center",
        title: "Here's what I remember",
        body: "I keep notes as we work. Fix anything that's off."
      }]
    }]
  },
  // Setup, where the credits are earned, and the end once everything else is done.
  {
    id: "setup",
    audience: "everyone",
    view: "setup",
    onVisit: true,
    upNext: SETUP_CREDITS ? "see how to earn your free credits" : "see what is left to set up",
    tips: [{
      id: "setup",
      targets: [{
        anchor: "setup-summary",
        side: "bottom",
        align: "end",
        title: SETUP_CREDITS ? "Earn free credits" : "Your setup",
        body: SETUP_CREDITS ? {
          admin: "This is your setup. Finish these tasks to earn up to {label} in free credits to use.",
          member: "This is your setup. Finishing these tasks earns your workspace up to {label} in free credits."
        } : "This is your setup. Finish these tasks to get the most out of Puffle."
      }],
      action: { label: "Got it" }
    }]
  },
  {
    id: "finale",
    audience: "everyone",
    view: "setup",
    last: true,
    upNext: "finish the tutorial",
    tips: [{
      id: "finale",
      targets: [{
        anchor: null,
        title: "You're all set",
        body: "That's the tour. Puffle, your new teammate, is ready to take on real work with you."
      }],
      action: { label: "Start working" },
      celebration: "corners"
    }]
  }
];
