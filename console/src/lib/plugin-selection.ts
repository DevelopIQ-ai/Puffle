/** Keep saved accounts that need repair addressable in the Plugins detail view. */
export function selectedPluginItem<T extends { id: string; slug?: string }>(
  selected: string | null,
  ...groups: ReadonlyArray<ReadonlyArray<T>>
): T | null {
  if (selected === null) return null;
  for (const group of groups) {
    const item = group.find((entry) => entry.id === selected || entry.slug === selected);
    if (item) return item;
  }
  return null;
}
