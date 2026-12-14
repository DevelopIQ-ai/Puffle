/**
 * Hiding a known secret from text. Used wherever the runtime holds a value that
 * must never come back to the model: the environment-variable request, and the
 * output of browser scripts.
 */

/** Every form a value can come back in as text, longest first so a longer one is never half-scrubbed. */
export function secretForms(values: readonly string[]): string[] {
  return [...new Set(values.flatMap((value) => {
    const bytes = Buffer.from(value, "utf8");
    const base64 = bytes.toString("base64");
    return [
      value,
      encodeURIComponent(value),
      JSON.stringify(value).slice(1, -1),
      base64,
      base64.replace(/=+$/, ""),
      bytes.toString("base64url"),
      // Matched without regard to case, so this also covers upper-case hex.
      bytes.toString("hex")
    ];
  }))]
    .filter((form) => form.length > 0)
    .sort((a, b) => b.length - a.length);
}

export const REDACTED = "[redacted]";

/**
 * Finds every form in one pass, longest first at each position, so a marker
 * already written is never scrubbed again by a shorter value inside it. Case
 * is ignored: hex and similar encodings come back in either case, and
 * redacting a little more than needed is the safe direction.
 */
export function secretMatcher(forms: readonly string[]): {
  scrub: (text: string) => string;
  /** Like scrub, but a hidden value spanning lines leaves its line breaks behind, so line numbers still hold. */
  scrubKeepingLines: (text: string) => string;
  holds: (text: string) => boolean;
  count: (text: string) => number;
} {
  if (forms.length === 0) return { scrub: (text) => text, scrubKeepingLines: (text) => text, holds: () => false, count: () => 0 };
  const source = forms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const everywhere = new RegExp(source, "gi");
  const anywhere = new RegExp(source, "i");
  return {
    scrub: (text) => text.replace(everywhere, REDACTED),
    scrubKeepingLines: (text) => text.replace(everywhere, (value) => REDACTED + (value.match(/\r?\n/g) ?? []).join("")),
    holds: (text) => anywhere.test(text),
    count: (text) => text.match(everywhere)?.length ?? 0
  };
}
