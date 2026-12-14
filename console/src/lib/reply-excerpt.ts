/** Flattens markdown into one quiet line of prose for a preview to clamp. */
export function replyExcerpt(text: string, limit = 280): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>)\s*/gm, "")
    .replace(/\*\*?|__|`+|~~/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, limit);
}
