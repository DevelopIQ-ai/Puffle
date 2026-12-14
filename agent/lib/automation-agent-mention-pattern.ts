/** Shared browser/runtime matching; callers supply their public aliases. */
export function automationAgentAliasMatches(aliases: readonly string[], text: string): Array<{ start: number; end: number }> {
  const normalized = text.normalize("NFKC");
  return [...new Set(aliases.map(alias => alias.normalize("NFKC").trim().replace(/\s+/gu, " ")))].flatMap(alias => {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/ /gu, "\\s+");
    const pattern = new RegExp(`(^|[\\s(])(${escaped})(?![\\p{L}\\p{N}_-])`, "giu");
    return [...normalized.matchAll(pattern)].map(match => ({
      start: match.index + match[1]!.length,
      end: match.index + match[0].length
    }));
  });
}
