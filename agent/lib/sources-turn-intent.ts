import { askDecisions } from "@puffle/memory";

/**
 * Whether the sources row belongs under a turn's answer. A turn that exists to
 * answer a question benefits from listing the pages its searches read; a turn
 * that exists to do something (connect a service, run a task, drive a browser)
 * reads as noise with them. The classifier judges that intent from the person's message;
 * the regex stands in when the classifier cannot answer.
 */

/** The classifier must be at least this sure before the intent counts as expressed. */
export const SOURCES_INTENT_THRESHOLD = 0.7;

const QUESTIONS = {
  sources: "Is the person asking a question or asking the assistant to look something up, so that listing the web pages its answer read would help them? Answer no if they are asking the assistant to do something instead: connect, link, set up or add a service, connector, integration or plugin, run an action or task, control a browser or computer, send or post something, or change anything."
} as const;

/** Deterministic classifier, used when the classifier is unavailable. Exported for tests. */
export function regexShowsSources(text: string): boolean {
  if (/\b(?:connect|link|set ?up|setup|add|install|enable|integrat\w*|plugin|connector|create|make|build|write|draft|send|post|run|execute|schedule|automate|open|visit|close|cancel|stop|sign[ -]?in|log[ -]?in|deploy|update|change|edit|delete|remove|fix|book|order|pay|transfer)\b/iu.test(text)) {
    return false;
  }
  return true;
}

/**
 * Reads the person's message once and answers whether its turn should carry a
 * sources row (memoized per text, so every message sharing that text pays for
 * it once). Falls back to the regex when the classifier cannot answer.
 */
export async function turnShowsSources(userText: string): Promise<boolean> {
  const text = userText.trim();
  if (!text) return false;
  const answers = await askDecisions({ latest_user_message: text }, QUESTIONS);
  if (answers) return answers.sources >= SOURCES_INTENT_THRESHOLD;
  return regexShowsSources(text);
}
