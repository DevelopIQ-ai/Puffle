import type { ExternalIntegration, MemoryPackageTree, MemoryTreeEntry } from "./console-api";

export interface MemoryNavigationEntry extends MemoryTreeEntry {
  packageLabel: string;
  personal: boolean;
}

export interface MemoryNavigationPackage extends Omit<MemoryPackageTree, "entries"> {
  entries: MemoryNavigationEntry[];
}

/** Plugin navigation is a view over saved notes, never a second memory store. */
export function memoryNavigation(
  tree: readonly MemoryPackageTree[],
  connected: readonly Pick<ExternalIntegration, "slug" | "label">[]
): MemoryNavigationPackage[] {
  const packages = tree.map(pkg => ({ ...pkg, entries: pkg.entries.map(entry => ({
    ...entry, packageLabel: pkg.label, personal: pkg.group === "user"
  })) }));
  for (const plugin of connected) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(plugin.slug)) continue;
    const label = `connections/${plugin.slug}`;
    const saved = packages.find(pkg => pkg.label === label);
    const title = plugin.label ?? plugin.slug.charAt(0).toUpperCase() + plugin.slug.slice(1);
    if (saved) saved.title = title;
    else packages.push({ label, group: "connection", title, you: false, writable: false, entries: [] });
  }
  const plugins = packages.filter(pkg => pkg.group === "connection");
  for (const pkg of packages.filter(pkg => pkg.group === "user")) {
    for (const entry of pkg.entries) {
      const name = entry.path.slice(pkg.label.length + 1);
      if (name === "index.md") continue;
      // An explicit note association is required. Topic filenames are not
      // evidence that a note belongs to a service (for example linear algebra).
      if (entry.plugin === undefined || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(entry.plugin)) continue;
      const label = `connections/${entry.plugin}`;
      let plugin = plugins.find(candidate => candidate.label === label);
      if (!plugin) {
        plugin = { label, group: "connection", title: entry.plugin.charAt(0).toUpperCase() + entry.plugin.slice(1), you: false, writable: false, entries: [] };
        packages.push(plugin);
        plugins.push(plugin);
      }
      plugin.entries.push(entry);
    }
  }
  return packages;
}
