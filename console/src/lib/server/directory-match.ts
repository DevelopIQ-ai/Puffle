/**
 * Matches a free-text description of a wanted automation to the best directory
 * entries with typed classification. Two rounds of boolean questions:
 * first which categories the description belongs in, then which entries inside
 * those categories (plus any keyword hits) answer it. Classification resolves to
 * `undefined` whenever the provider is unconfigured, times out, or answers
 * unexpectedly, and every stage treats that as "use the deterministic path",
 * so a provider outage degrades matching to the ordinary keyword search.
 */
import { askDecisions, resetDecisionsCache, type AskDecisionsOptions } from "@puffle/memory";
import {
  AUTOMATION_DIRECTORY,
  automationDirectoryCategories,
  searchAutomationDirectory,
  type AutomationDirectoryEntry
} from "../automation-directory";

const CATEGORY_CONFIDENCE = 0.45;
const CATEGORIES_WHEN_UNSURE = 3;
const QUESTIONS_PER_CALL = 24;
const CONCURRENT_CALLS = 8;
const CALL_TIMEOUT_MS = 5_000;
const MATCH_LIMIT = 24;

/** Words too generic to pull candidates on their own. */
const STOP_WORDS = new Set([
  "about", "after", "agent", "agents", "automation", "automations", "before",
  "being", "could", "every", "first", "gives", "helps", "keeps", "looks",
  "makes", "needs", "other", "should", "takes", "their", "there", "these",
  "thing", "those", "wants", "watch", "where", "which", "while", "would"
]);

/**
 * Everything the query points at deterministically: the whole phrase first,
 * then each meaningful word, so "tell me when stripe disputes land" still
 * surfaces the stripe cards for the classifier to judge.
 */
export function directorySearchCandidates(query: string): AutomationDirectoryEntry[] {
  const seen = new Set<string>();
  const found: AutomationDirectoryEntry[] = [];
  const add = (entry: AutomationDirectoryEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    found.push(entry);
  };
  for (const entry of searchAutomationDirectory(query)) add(entry);
  for (const word of query.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length < 5 || STOP_WORDS.has(word)) continue;
    for (const entry of searchAutomationDirectory(word)) add(entry);
  }
  return found;
}

export interface DirectoryMatch {
  engine: "semantic" | "keyword";
  ids: string[];
}

export interface DirectoryMatchOptions {
  /** Test seam: forwarded to askDecisions so a fake provider can answer. */
  fetch?: AskDecisionsOptions["fetch"];
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function categoryQuestions(categories: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    categories.map((category) => [
      category,
      `The person described an agent they want. Does it belong in the "${category}" group?`
    ])
  );
}

function entryInstruction(entry: AutomationDirectoryEntry): string {
  const summary = entry.summary.length > 220 ? `${entry.summary.slice(0, 217)}...` : entry.summary;
  return `Is "${entry.name}" the kind of agent the person described? ${summary}`;
}

function pickCategories(answers: Record<string, number>): Set<string> {
  const ranked = Object.entries(answers).sort((a, b) => b[1] - a[1]);
  const confident = ranked.filter(([, probability]) => probability >= CATEGORY_CONFIDENCE);
  const picked = (confident.length > 0 ? confident : ranked.slice(0, CATEGORIES_WHEN_UNSURE)).slice(0, 4);
  return new Set(picked.map(([category]) => category));
}

function candidatesFor(categories: Set<string>, query: string): AutomationDirectoryEntry[] {
  const seen = new Set<string>();
  const candidates: AutomationDirectoryEntry[] = [];
  const add = (entry: AutomationDirectoryEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    candidates.push(entry);
  };
  // No cap on the pool: any limit can exclude the card the classifier would have picked.
  // The union of keyword hits and picked categories is at most the catalog
  // itself, and ranking is bounded by CALL_TIMEOUT_MS per batched call.
  for (const entry of directorySearchCandidates(query)) add(entry);
  for (const entry of AUTOMATION_DIRECTORY) {
    if (categories.has(entry.category)) add(entry);
  }
  return candidates;
}

async function rankEntries(
  candidates: readonly AutomationDirectoryEntry[],
  query: string,
  options: DirectoryMatchOptions
): Promise<Map<string, number> | undefined> {
  const scores = new Map<string, number>();
  const batches: AutomationDirectoryEntry[][] = [];
  for (let index = 0; index < candidates.length; index += QUESTIONS_PER_CALL) {
    batches.push(candidates.slice(index, index + QUESTIONS_PER_CALL));
  }
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (next < batches.length && !failed) {
      if (options.signal?.aborted) return;
      const batch = batches[next++]!;
      const answers = await askDecisions(
        { request: query },
        Object.fromEntries(batch.map((entry) => [entry.id, entryInstruction(entry)])),
        { fetch: options.fetch, env: options.env, signal: options.signal, timeoutMs: CALL_TIMEOUT_MS }
      );
      if (answers === undefined) {
        failed = true;
        return;
      }
      for (const entry of batch) scores.set(entry.id, answers[entry.id] ?? 0);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT_CALLS, batches.length) }, () => worker()));
  // A partial ranking would silently drop every agent in the unanswered
  // batches, so one failed call forfeits the classifier ordering to the keyword path.
  return failed ? undefined : scores;
}

/**
 * Ranks directory entries for a free-text description. Classifier answers get sorted
 * strongest first; any failure returns the keyword ordering instead, so the
 * caller always has ids to show.
 */
export async function matchAutomationDirectory(
  query: string,
  options: DirectoryMatchOptions = {}
): Promise<DirectoryMatch> {
  const categories = automationDirectoryCategories();
  const keywordIds = directorySearchCandidates(query).map((entry) => entry.id);
  const fallback: DirectoryMatch = { engine: "keyword", ids: keywordIds };

  const categoryAnswers = await askDecisions({ request: query }, categoryQuestions(categories), {
    fetch: options.fetch,
    env: options.env,
    signal: options.signal,
    timeoutMs: CALL_TIMEOUT_MS
  });
  if (categoryAnswers === undefined || options.signal?.aborted) return fallback;

  const candidates = candidatesFor(pickCategories(categoryAnswers), query);
  if (candidates.length === 0) return fallback;

  const scores = await rankEntries(candidates, query, options);
  if (scores === undefined || options.signal?.aborted) return fallback;

  const ids = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MATCH_LIMIT)
    .map(([id]) => id);
  return { engine: "semantic", ids };
}

/** Test seam: forgets memoized classifier answers between tests. */
export function resetDirectoryMatchCache(): void {
  resetDecisionsCache();
}
