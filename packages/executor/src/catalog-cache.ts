/**
 * A short-lived cache of one connector's live tool list.
 *
 * One fixed plugin operation read the same catalog three times: the preflight
 * contract check, codemode's discovery for the program, and the approval
 * decision. Each read is a runner round trip. The list only changes when a
 * connector is deployed or an account changes, so within one tenant and one
 * subject it is served from memory for a short while, and every connection
 * mutation drops the tenant's entries. Account resolution, policy and the
 * provider call itself are never cached: a stale list can at worst name a
 * tool the live call then refuses.
 *
 * The three readers ask with different shapes (one pins a deployment, one an
 * expected profile revision, one pages), so the cache keeps one complete,
 * name-sorted list per connector, profile and requested version. A matching
 * current list can serve pinned reads, but pinned reads never populate the
 * current list:
 * a pinned deployment or revision that differs from the cached list goes to
 * the live catalog, and a page is cut from the list the way the SDK cuts it.
 */
import { Effect } from "effect";
import type { Executor } from "@executor-js/sdk/core";

/** Five minutes: a person typing a follow-up takes longer than one, and a tool list changes only when a connector is deployed. */
export const DEFAULT_CATALOG_CACHE_TTL_MS = 300_000;
const MAX_ENTRIES = 500;
/** The SDK's own default page size. */
const DEFAULT_PAGE_LIMIT = 2_000;

type ListInput = Parameters<Executor["tools"]["list"]>[0];
type ListPage = Effect.Success<ReturnType<Executor["tools"]["list"]>>;

interface Entry {
  readonly expiresAt: number;
  readonly page: ListPage;
}

const entries = new Map<string, Entry>();
const pendingReads = new Map<string, Set<{ invalidated: boolean }>>();

function invalidatePending(orgId: string): void {
  for (const pending of pendingReads.get(orgId) ?? []) pending.invalidated = true;
}

const baseKeyOf = (orgId: string, subject: string, input: ListInput): string =>
  `${orgId}\u0000${subject}\u0000${String(input.app)}\u0000${input.profile === undefined ? "" : String(input.profile)}`;

const keyOf = (orgId: string, subject: string, input: ListInput): string =>
  `${baseKeyOf(orgId, subject, input)}\u0000${JSON.stringify([input.deployment ?? null, input.expectedProfileRevision ?? null])}`;

/** Drops every cached list of one tenant. Called after any connection or definition change. */
export function invalidateExecutorCatalog(orgId: string): void {
  invalidatePending(orgId);
  const prefix = `${orgId}\u0000`;
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
}

/** Test and operator hook: empties the whole cache. */
export function clearExecutorCatalogCache(): void {
  for (const orgId of pendingReads.keys()) invalidatePending(orgId);
  entries.clear();
}

/** Cuts one page from a complete list exactly as the SDK does: by name, after the cursor, up to the limit. */
function pageOf(full: ListPage, input: ListInput): ListPage {
  const limit = input.limit === undefined ? DEFAULT_PAGE_LIMIT : Number(input.limit);
  const after = input.cursor === undefined ? undefined : String(input.cursor);
  const sorted = full.items.filter(tool => after === undefined || tool.name > after);
  const items = sorted.slice(0, limit);
  const last = items.at(-1);
  return {
    ...full,
    items,
    ...(last !== undefined && sorted.length > items.length ? { next: last.name as unknown as ListPage["next"] } : {})
  } as ListPage;
}

export function withCatalogCache(executor: Executor, orgId: string, subject: string, ttlMs: number): Executor {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return executor;
  const list: Executor["tools"]["list"] = (input) => Effect.suspend(() => {
    const key = keyOf(orgId, subject, input);
    const currentKey = keyOf(orgId, subject, { ...input, deployment: undefined, expectedProfileRevision: undefined });
    const hit = entries.get(key) ?? entries.get(currentKey);
    if (hit !== undefined && hit.expiresAt <= Date.now()) entries.delete(key);
    const fresh = hit !== undefined && hit.expiresAt > Date.now() ? hit.page : undefined;
    const usable = fresh !== undefined
      && (input.deployment === undefined || String(input.deployment) === String(fresh.deployment))
      && (input.expectedProfileRevision === undefined || input.expectedProfileRevision === fresh.profileRevision);
    if (usable) return Effect.succeed(pageOf(fresh, input));
    // Remove only this selector; a pinned read cannot replace current discovery.
    entries.delete(key);
    const pending = { invalidated: false };
    const active = pendingReads.get(orgId) ?? new Set<{ invalidated: boolean }>();
    active.add(pending);
    pendingReads.set(orgId, active);
    return executor.tools.list(input).pipe(Effect.tap(page => Effect.sync(() => {
      // Only a complete, unpaged answer can serve every later shape.
      if (pending.invalidated || input.cursor !== undefined || page.next !== undefined) return;
      if (entries.size >= MAX_ENTRIES) entries.clear();
      entries.set(key, { expiresAt: Date.now() + ttlMs, page });
    })), Effect.ensuring(Effect.sync(() => {
      active.delete(pending);
      if (active.size === 0) pendingReads.delete(orgId);
    })));
  });
  const call: Executor["tools"]["call"] = (input, options) => executor.tools.call(input, options).pipe(Effect.tapError(error => Effect.sync(() => {
    if (["ToolNotFound", "ProfileConflict", "ProfileNotFound", "DeploymentNotFound", "AppNotFound", "AppNotDeployed"].includes(error._tag)) {
      invalidatePending(orgId);
      const prefix = baseKeyOf(orgId, subject, input) + "\u0000";
      for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
    }
  })));
  const deploy: Executor["apps"]["deploy"] = input => executor.apps.deploy(input).pipe(
    Effect.tap(() => Effect.sync(() => invalidateExecutorCatalog(orgId))));
  return { ...executor, apps: { ...executor.apps, deploy }, tools: { ...executor.tools, list, call } };
}
