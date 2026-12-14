export const DOCS_GROUPS = [
  "Start here",
  "Work with Puffle",
  "Plugins and channels",
  "Agents",
  "Workspace and account",
  "Help",
] as const;
export type DocsGroup = (typeof DOCS_GROUPS)[number];
export interface DocsLink {
  title: string;
  url: string;
  description: string;
  group: DocsGroup;
  order: number;
}
export interface DocsSearchEntry {
  title: string;
  url: string;
  section?: string;
  content: string;
  aliases: string[];
}

/** Search only the reviewed public collection; never send queries to the server. */
export function searchDocs(
  entries: DocsSearchEntry[],
  query: string,
): DocsSearchEntry[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean);
  if (!terms.length) return [];
  return entries
    .map((entry) => {
      const title = entry.title.toLocaleLowerCase();
      const section = (entry.section ?? "").toLocaleLowerCase();
      const aliases = entry.aliases.join(" ").toLocaleLowerCase();
      const text = `${title} ${section} ${aliases} ${entry.content.toLocaleLowerCase()}`;
      if (!terms.every((term) => text.includes(term)))
        return { entry, score: 0 };
      const score = terms.reduce(
        (sum, term) =>
          sum +
          (title.includes(term) ? 8 : 0) +
          (section.includes(term) ? 5 : 0) +
          (aliases.includes(term) ? 3 : 0) +
          1,
        0,
      );
      return { entry, score };
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map(({ entry }) => entry);
}
