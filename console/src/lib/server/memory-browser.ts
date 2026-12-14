import { MemoryStore, listPackages, packageOfPath, type MemoryPackages } from "@puffle/memory";

/**
 * The console's read-only view of an org's memory, mounted without write
 * access. Shared packages (org, connections, automations) are visible to every
 * member; of the user packages only the caller's own is mounted, so another
 * person's notes are not listed, readable, or searchable here. The org and the
 * caller come from `withConsoleOrg`; nothing here reads them from the request.
 */
export async function memoryBrowser(orgId: string, clerkUserId: string): Promise<MemoryPackages> {
  const packages = (await listPackages(orgId)).filter((pkg) => pkg.kind !== "user" || pkg.clerkUserId === clerkUserId);
  const mounted = packages.map((pkg) => ({ package: pkg, writable: false }));
  if (!packages.some((pkg) => pkg.kind === "org")) mounted.unshift({ package: { kind: "org" }, writable: false });
  return new MemoryStore(orgId).packages(mounted);
}

/**
 * The same view narrowed to the package one path is in, for reading a single
 * note without listing the org's packages first. Null for a path outside every
 * package this member may see, so another person's notes are never mounted.
 */
export function memoryNoteBrowser(orgId: string, clerkUserId: string, path: string): MemoryPackages | null {
  const pkg = packageOfPath(path);
  if (pkg === null || pkg.kind === "connections" || (pkg.kind === "user" && pkg.clerkUserId !== clerkUserId)) return null;
  return new MemoryStore(orgId).packages([{ package: pkg, writable: false }]);
}

export function validMemoryPath(path: string | null): path is string {
  return path !== null && path.length > 0 && path.length <= 400 && path.endsWith(".md") && !path.includes("..");
}
