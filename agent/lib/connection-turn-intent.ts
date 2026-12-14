import type { ModelMessage } from "ai";
import { askDecisions } from "@puffle/memory";
import { isHumanUserMessage } from "./human-messages.ts";

function messageText(message: ModelMessage): string {
  return typeof message.content === "string" ? message.content : message.content
    .filter(part => part.type === "text").map(part => part.text).join(" ");
}

export function latestConnectionUserText(messages: readonly ModelMessage[]): string {
  const message = [...messages].reverse().find(isHumanUserMessage);
  return message ? messageText(message) : "";
}

/** How much of the assistant's last message the classifier reads; the offer sits at its end. */
const PRIOR_ASSISTANT_CHARS = 1000;

/**
 * What the assistant said directly before the latest human message, so a bare
 * "yeah you can" can be read as the answer to its question. Only an assistant
 * message between the two human messages counts, and only its text parts.
 */
export function priorAssistantText(messages: readonly ModelMessage[]): string {
  let index = messages.length - 1;
  while (index >= 0 && !isHumanUserMessage(messages[index]!)) index--;
  for (index--; index >= 0; index--) {
    const message = messages[index]!;
    if (isHumanUserMessage(message)) return "";
    if (message.role !== "assistant") continue;
    const text = messageText(message).trim();
    if (text) return text.slice(-PRIOR_ASSISTANT_CHARS);
  }
  return "";
}

/** The classifier must be at least this sure before an intent counts as expressed. */
export const INTENT_THRESHOLD = 0.7;

export interface ConnectionTurnIntent {
  setup: boolean;
  continuation: boolean;
  cancelBrowser: boolean;
  website: boolean;
  closeBrowser: boolean;
}

/**
 * Appended to every question. The assistant's last message is only context for
 * what a short reply is answering; it never counts as the person's own words.
 */
const REPLY_CONTEXT = " If previous_assistant_message is present, a short reply such as yes, sure, go ahead or that one counts when it agrees to something that message asked or offered and the question above is about that same thing. Without such an offer a short reply says nothing here. The assistant's own words never count as the person's request.";

const BASE_QUESTIONS = {
  setup: "Is the person asking, right now, to connect a new service or set up a new connection, integration or plugin? Answer no if they are declining, asking about status or progress, or asking why.",
  continuation: "Is the person saying they have finished signing in or telling the assistant to continue, go ahead, retry, or try the interrupted work again? A retry asks for another attempt, not proof that sign-in succeeded. Answer no if they decline another attempt, ask only about status or why something failed, or say they are not done, are still waiting, or cannot sign in.",
  cancelBrowser: "Is the person asking to cancel, stop, close, skip or abandon the browser sign-in or login? Answer no if they say not to cancel it.",
  website: "Is the person explicitly asking the assistant to open, use, visit or continue on a website, browser, dashboard or URL?",
  closeBrowser: "Is the person explicitly asking to close, shut down, quit, stop or end the browser itself? Answer no if they say not to close it, or if they only mean to finish or stop a task."
} as const;

const QUESTIONS = Object.fromEntries(
  Object.entries(BASE_QUESTIONS).map(([name, question]) => [name, question + REPLY_CONTEXT])
) as Record<keyof typeof BASE_QUESTIONS, string>;

/** An offer to act: the verb must follow the phrase, so "should I stop trying to open it" is not one. */
const OFFER_FRAME = "(?:want me to|would you like me to|do you want me to|should i|shall i|can i|may i|could i)\\s+(?:(?:go ahead and|now|just|also)\\s+)?";
const offer = (verbs: string, rest = "") => new RegExp(`\\b${OFFER_FRAME}(?:${verbs})\\b${rest}`, "iu");

/** What the assistant's closing question must offer for a bare yes to mean each intent; any one pattern suffices. */
const OFFERS = {
  // "connect" takes any object ("connect GitHub"); "add" and "set up" also need a connection word, so "add an event" does not count.
  setup: [offer("connect"), offer("set up|setup|add", ".{0,80}\\b(?:connection|connector|integration|plugin|account|service)\\b")],
  continuation: [
    // "finish" and "complete" must be about signing in, not one step of it such as a password or captcha.
    /^(?:(?:have|did) you (?:(?:finish(?:ed)?|complete(?:d)?) (?:the |your )?(?:sign(?:ing|ed)?|log(?:ging|ged)?)[ -]?in(?:to)?|(?:signed|logged) in(?:to)?|done)\b|are you (?:done|finished)\b|are you ready(?: (?:to|for me to) (?:continue|proceed|resume))?\s*\?$)(?!.*\b(?:not|more time|still|wait|stop|cancel|skip|abandon|close)\b)/iu,
    // Only a bare "continue?", never "continue trying to ...".
    new RegExp(`\\b${OFFER_FRAME}(?:continue|proceed|resume|go ahead)\\s*\\?$`, "iu")
  ],
  cancelBrowser: [offer("cancel|skip|abandon|stop", ".{0,160}\\b(?:sign[ -]?in|login|log[ -]?in)\\b")],
  // Opening or visiting a site or page is a clear offer; "check" and "use" need a stricter object so "check the next page of results" is not one.
  website: [
    offer("open|visit|go to|log in to|sign in to", ".{0,160}\\b(?:website|site|page|browser|dashboard)\\b"),
    offer("check|use", ".{0,160}\\b(?:website|browser|dashboard)\\b")
  ],
  closeBrowser: [offer("close|shut down|quit|end", ".{0,40}\\bbrowser\\b")]
} as const;

/** The assistant's closing question is itself a single offer of this kind. */
function offers(kind: keyof typeof OFFERS, prior: string): boolean {
  const closing = prior.trim().split(/(?<=[.!?])\s+/u).pop() ?? "";
  // A choice between alternatives is not answered by a bare yes.
  return closing.endsWith("?") && !/\bor\b/iu.test(closing) && OFFERS[kind].some(pattern => pattern.test(closing));
}
/** A bare yes, optionally with a short go-ahead. Anything longer needs a real reading. */
const CONSENT = /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|please|absolutely)[,.!]?\s*)*(?:(?:you can|you may|go ahead|do it|go for it|sounds good|that works|please do)[.!\s]*)?$/iu;

/** Deterministic classifiers, used when the classifier is unavailable. Exported for tests. */
export const regexIntent = {
  setup(text: string, prior = ""): boolean {
    if (/\b(?:not|don't|dont|never|status|progress|why)\b/iu.test(text)) return false;
    if (offers("setup", prior) && CONSENT.test(text)) return true;
    return /^(?:(?:please|now|ok|okay)[,.]?\s+)*(?:(?:can|could|would) you\s+)?(?:connect\s+\S|(?:set up|setup|add)\s+(?:a\s+|the\s+)?(?:new\s+)?(?:connection|connector|integration|plugin)\b|(?:start|begin)\s+(?:a\s+)?new\s+connection\s+task\b)/iu.test(text);
  },
  continuation(text: string, prior = ""): boolean {
    if (/\b(?:not|haven't|havent|don't|dont|cannot|can't|still|waiting)\b/iu.test(text)) return false;
    if (offers("continuation", prior) && CONSENT.test(text)) return true;
    if (!/\b(?:why|status|progress)\b/iu.test(text) && /^(?:(?:please|ok|okay|yes)[,.!]?\s+)*(?:retry|try again)\b/iu.test(text)) return true;
    return /^(?:(?:ok|okay|yes)[,.!]?\s*)?(?:(?:i(?:'m| am|'ve| have)?\s+)?(?:signed in|logged in|finished signing in)|done|ready|continue|resume|go ahead)(?:[.!\s]*$|[.!;,\n]\s*\S|\s+and\s+\S)/iu.test(text);
  },
  cancelBrowser(text: string, prior = ""): boolean {
    if (/\b(?:not|don't|dont|never)\b/iu.test(text)) return false;
    if (offers("cancelBrowser", prior) && CONSENT.test(text)) return true;
    return /^(?:please\s+)?(?:(?:can|could|would) you\s+)?(?:cancel|stop|close|skip|abandon)\s+(?:(?:the|this|my)\s+)?(?:browser|sign[ -]?in|login|log[ -]?in)\b/iu.test(text);
  },
  website(text: string, prior = ""): boolean {
    if (/\b(?:not|don't|dont|never|why|whether)\b/iu.test(text)) return false;
    if (offers("website", prior) && CONSENT.test(text)) return true;
    return /^(?:(?:please|ok|okay|yes|now)[,.!]?\s+)*(?:(?:can|could|would) you\s+)?(?:open|use|visit|navigate to|go to|switch to|continue (?:in|on|with))\s+.{0,160}\b(?:website|browser|dashboard)\b/iu.test(text)
      || /^(?:(?:please|ok|okay|yes)[,.!]?\s+)*(?:use|open|visit|go to)\s+https:\/\/\S+[.!\s]*$/iu.test(text);
  },
  closeBrowser(text: string, prior = ""): boolean {
    if (/\b(?:do\s+not|don't|dont|never)\s+(?:close|shut\s+down|terminate|stop|end|quit)\s+(?:(?:the|this|my|current)\s+)?browser\b/iu.test(text)) return false;
    if (offers("closeBrowser", prior) && CONSENT.test(text)) return true;
    return /\b(?:close|shut\s+down|terminate|stop|end|quit)\s+(?:(?:the|this|my|current)\s+)?browser\b/iu.test(text);
  }
} as const;

/**
 * Reads the latest human message once, together with what the assistant said
 * just before it, and answers all five questions in one classifier call (memoized per
 * request, so the tools sharing a step pay for it once). Falls back to the
 * regex classifiers when the classifier cannot answer.
 */
export async function connectionTurnIntent(messages: readonly ModelMessage[], signal?: AbortSignal): Promise<ConnectionTurnIntent> {
  const text = latestConnectionUserText(messages).trim();
  if (!text) return { setup: false, continuation: false, cancelBrowser: false, website: false, closeBrowser: false };
  const prior = priorAssistantText(messages);
  const answers = await askDecisions({ latest_user_message: text, ...(prior ? { previous_assistant_message: prior } : {}) }, QUESTIONS, { signal });
  if (answers) {
    return {
      setup: answers.setup >= INTENT_THRESHOLD,
      continuation: answers.continuation >= INTENT_THRESHOLD,
      cancelBrowser: answers.cancelBrowser >= INTENT_THRESHOLD,
      website: answers.website >= INTENT_THRESHOLD,
      closeBrowser: answers.closeBrowser >= INTENT_THRESHOLD
    };
  }
  return {
    setup: regexIntent.setup(text, prior),
    continuation: regexIntent.continuation(text, prior),
    cancelBrowser: regexIntent.cancelBrowser(text, prior),
    website: regexIntent.website(text, prior),
    closeBrowser: regexIntent.closeBrowser(text, prior)
  };
}

/** Conservative extra Browser guard before setup starts. This hint does not
 * identify tasks or reset budgets; the runtime tracks that lifecycle. */
export async function connectionSetupHint(messages: readonly ModelMessage[]): Promise<boolean> {
  return (await connectionTurnIntent(messages)).setup;
}

export async function browserContinuationRequested(messages: readonly ModelMessage[]): Promise<boolean> {
  return (await connectionTurnIntent(messages)).continuation;
}

export async function browserCancellationRequested(messages: readonly ModelMessage[]): Promise<boolean> {
  return (await connectionTurnIntent(messages)).cancelBrowser;
}

/** Only an explicit, non-negated request in the latest human message closes the browser. */
export async function browserCloseRequested(messages: readonly ModelMessage[]): Promise<boolean> {
  return (await connectionTurnIntent(messages)).closeBrowser;
}

/** Only the latest human message can explicitly choose the website alternative. */
export async function explicitWebsiteRequested(messages: readonly ModelMessage[]): Promise<boolean> {
  return (await connectionTurnIntent(messages)).website;
}
