/**
 * Eve's text arrives in uneven pieces: a few characters every frame or two,
 * then a pause of a second or more, then a few lines at once. Drawn as it
 * arrives, each burst lands in one frame and moves the chat by several lines.
 * A reply shows its new text at a pace instead: every frame it closes part of
 * the gap to what has arrived, so a burst unfolds over a few hundred
 * milliseconds and a pause is partly covered by text already received.
 */

/** About how long the gap takes to close by two thirds while a reply streams. */
export const STREAMING_PACE_MS = 350;
/** Once the reply has finished, its last words follow faster. */
export const FINISHED_PACE_MS = 120;
/** The slowest the gap closes, so a small remainder never trickles. */
export const MIN_PACE_CHARS_PER_SECOND = 80;

/** How many characters to show after `elapsedMs`, starting from `shown`, toward `target`. */
export function pacedLength(shown: number, target: number, elapsedMs: number, paceMs = STREAMING_PACE_MS): number {
  if (shown >= target) return target;
  const elapsed = Math.max(0, elapsedMs);
  const gap = target - shown;
  const step = Math.max(gap * (1 - Math.exp(-elapsed / paceMs)), MIN_PACE_CHARS_PER_SECOND * elapsed / 1000);
  return Math.min(target, shown + step);
}

/** How far back a cut looks for a space before it cuts between characters. */
const WORD_LOOKBACK = 24;

/**
 * Where to cut `text` so the shown part ends between words: each word appears
 * whole, once, rather than growing a letter at a time inside its fade. Text
 * written without spaces, such as Chinese or Japanese, is cut between
 * characters instead, so it streams rather than waiting for the whole reply.
 */
export function wordCut(text: string, length: number): number {
  if (length >= text.length) return text.length;
  const end = Math.max(0, Math.floor(length));
  for (let at = end; at > 0 && at >= end - WORD_LOOKBACK; at -= 1) {
    if (/\s/u.test(text[at]!)) return at;
  }
  // The opening word waits to be whole, like any other.
  if (end <= WORD_LOOKBACK) return 0;
  // Never between the two halves of one character, such as an emoji.
  return end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!) ? end - 1 : end;
}
