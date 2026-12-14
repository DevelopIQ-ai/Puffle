/**
 * The Integrations pane is a catalogue: one flat list of everything Puffle can
 * be connected to, grouped into categories, searched and filtered. Only the
 * selection rules live here, with no react in them, so the pane stays markup
 * and this stays testable.
 */

/**
 * A row's connection state, independent of any tab. "needs_attention" is a
 * setup that exists here but is broken or half-done and has to be repaired.
 */
export type ConnectionState = "not_connected" | "connected" | "needs_attention";

export type CatalogFilter = "all" | ConnectionState;

export interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  category: string;
  state: ConnectionState;
  /** Extra words a search should find this entry by, such as a vendor name. */
  keywords?: string[];
  /**
   * An entry a preview always keeps, such as the row that adds a custom service.
   * Without this, a row past the preview limit is hidden behind the expand control.
   */
  pinned?: boolean;
  /** Whether Puffle ships this plugin, rather than a service this workspace added. */
  official?: boolean;
  /** Whether this workspace has it, connected or not. */
  held?: boolean;
}

/** How many entries a category shows before it needs "show more". */
export const CATEGORY_PREVIEW = 4;

export function matchesQuery(entry: CatalogEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  const haystack = [entry.name, entry.description, ...(entry.keywords ?? [])].join(" ").toLowerCase();
  return haystack.includes(needle);
}

export function selectEntries<Entry extends CatalogEntry>(
  entries: Entry[],
  { filter, query }: { filter: CatalogFilter; query: string }
): Entry[] {
  return entries.filter((entry) => {
    if (filter === "connected" && entry.state !== "connected") return false;
    if (filter === "not_connected" && entry.state !== "not_connected") return false;
    if (filter === "needs_attention" && entry.state !== "needs_attention") return false;
    return matchesQuery(entry, query);
  });
}

/**
 * The first few entries of a category, plus any pinned ones wherever they sit,
 * so an always-visible row like "add your own" cannot end up behind the expand
 * control that would have been needed to find it.
 */
export function splitPreview<Entry extends CatalogEntry>(
  entries: Entry[],
  limit: number
): { shown: Entry[]; rest: Entry[] } {
  const shown: Entry[] = [];
  const rest: Entry[] = [];
  for (const [index, entry] of entries.entries()) {
    if (index < limit || entry.pinned === true) shown.push(entry);
    else rest.push(entry);
  }
  return { shown, rest };
}

/**
 * What a category's "see more" says: two of the names it is hiding and a count
 * of the rest, so the control tells you what is down there.
 */
export function describeRest(rest: { name: string }[]): string {
  const named = rest.slice(0, 2).map((entry) => entry.name);
  const others = rest.length - named.length;
  if (others === 0) return `See ${named.join(" and ")}`;
  return `See ${named.join(", ")}, and ${others} more`;
}



export interface CatalogCategory<Entry extends CatalogEntry> {
  title: string;
  entries: Entry[];
}

/**
 * Connected rows lead, then ones needing attention, then everything not
 * connected. A stable sort keeps the authored order within each state.
 */
const STATE_ORDER: Record<ConnectionState, number> = {
  connected: 0,
  needs_attention: 1,
  not_connected: 2
};

/**
 * Categories in the order given, dropping the ones nothing landed in, so a
 * search narrows the page down instead of leaving empty headings behind.
 */
export function groupByCategory<Entry extends CatalogEntry>(
  entries: Entry[],
  order: string[]
): CatalogCategory<Entry>[] {
  return order
    .map((title) => ({
      title,
      entries: entries
        .filter((entry) => entry.category === title)
        .sort((left, right) => {
          const stateDiff = STATE_ORDER[left.state] - STATE_ORDER[right.state];
          if (stateDiff !== 0) return stateDiff;
          const leftHeld = left.held === true ? 0 : 1;
          const rightHeld = right.held === true ? 0 : 1;
          return leftHeld - rightHeld;
        })
    }))
    .filter((category) => category.entries.length > 0);
}
