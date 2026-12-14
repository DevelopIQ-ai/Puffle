/** What a turn says while Puffle works before it has anything to show. */
export const THINKING_VERBS = [
  "Puffling",
  "Pondering",
  "Noodling",
  "Percolating",
  "Scheming",
  "Tinkering",
  "Mulling",
  "Brewing",
  "Conjuring",
  "Untangling",
  "Fluffing",
  "Rummaging",
  "Cogitating",
  "Simmering",
  "Hatching",
  "Daydreaming",
  "Sleuthing",
  "Marinating",
  "Finagling",
  "Whirring",
  "Doodling",
  "Musing",
  "Spelunking",
  "Crunching",
  "Wrangling",
  "Waddling",
] as const;

/** How long each verb holds before the next one takes over. */
export const THINKING_VERB_MS = 2_400;

/**
 * The verb for a moment in time. Every waiting row reads the same clock, so a
 * pending line that becomes a turn's activity row keeps the verb it showed.
 */
export function thinkingVerbAt(now: number): string {
  return THINKING_VERBS[Math.floor(now / THINKING_VERB_MS) % THINKING_VERBS.length]!;
}

/** Matches any one verb exactly, for tests that look for the waiting line. */
export const THINKING_VERB = new RegExp(`^(?:${THINKING_VERBS.join("|")})$`, "u");
