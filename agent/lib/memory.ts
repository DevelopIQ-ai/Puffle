import { MemoryStore, type MemoryPackages, type MountedPackage } from "@puffle/memory";
import { requireOrgCaller, type OrgScopedContext } from "./org.ts";

/**
 * One MemoryStore per org, cached per process. The store holds no connection
 * of its own: every call goes through the shared postgres pool, scoped to the
 * org, so a store is cheap to keep and safe to reuse across invocations.
 */
const stores = new Map<string, MemoryStore>();

export function memoryFor(orgId: string): MemoryStore {
  const existing = stores.get(orgId);
  if (existing) return existing;
  const store = new MemoryStore(orgId);
  stores.set(orgId, store);
  return store;
}

/**
 * Which memory packages a turn may see, decided from the verified session
 * auth and nothing else. The org package is always mounted. A person who
 * resolved to a clerk user (console session, or a slack/email sender
 * the member registry matched) also gets their own package; an unmatched
 * sender gets org only, so nothing personal is written under a guess. An
 * automation run mounts its automation's package instead of a person's.
 * Connection packages are the workspace's, like the org package: every turn
 * mounts them, since connected services live in the executor and are shared
 * by everyone in the org.
 */
export function mountsForCaller(ctx: OrgScopedContext): MountedPackage[] {
  const caller = requireOrgCaller(ctx);
  const attributes = ctx.session.auth.current?.attributes ?? {};
  const mounts: MountedPackage[] = [{ package: { kind: "org" }, writable: true }, { package: { kind: "connections" }, writable: true }];
  const automationId = attributes.automationId;
  if (caller.principalType === "service" && typeof automationId === "string" && automationId.length > 0) {
    mounts.push({ package: { kind: "automation", automationId }, writable: true });
    return mounts;
  }
  if (typeof caller.clerkUserId === "string" && caller.clerkUserId.length > 0) {
    mounts.push({ package: { kind: "user", clerkUserId: caller.clerkUserId }, writable: true });
  }
  return mounts;
}

/**
 * A path in a package the whole workspace reads: `org/` and every
 * `connections/<service>/`. Writes there wait for the person's approval.
 */
export function isSharedMemoryPath(path: string): boolean {
  return path.startsWith("org/") || path.startsWith("connections/");
}

/** The mounted view for this turn; call inside `withOrgScope`. */
export function memoryPackagesFor(ctx: OrgScopedContext): MemoryPackages {
  const { orgId } = requireOrgCaller(ctx);
  return memoryFor(orgId).packages(mountsForCaller(ctx));
}
