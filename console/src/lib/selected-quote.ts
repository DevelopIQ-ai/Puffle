/** Turns selected answer text into the markdown quote shown in the composer. */
export function formatSelectedQuote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line.length === 0 ? ">" : `> ${line}`))
    .join("\n");
}

/** Adds a selected answer after any text the member has already drafted. */
export function appendSelectedQuote(draft: string, selection: string): string {
  const quote = formatSelectedQuote(selection);
  const before = draft.trimEnd();
  return `${before.length === 0 ? "" : `${before}\n\n`}${quote}\n\n`;
}
