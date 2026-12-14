/**
 * The console's read cache.
 *
 * Every page used to paint nothing until its reads answered, and the shell
 * issued several of those reads twice during one startup. This store keeps
 * the last answer each read returned, so a page paints from what it already
 * knows and then verifies, and so identical reads in flight share one request.
 *
 * The contract every caller relies on:
 *
 * - A cached value is a starting point, never the answer. `peekQuery` hands
 *   it out synchronously for the first paint; `readQuery` always loads.
 * - Identical reads in flight share one request. This needs no identity: it
 *   joins concurrent calls of one module instance, and a change of scope
 *   drops every request in flight.
 * - A mutation invalidates the resources it can change. A read that began
 *   before that invalidation cannot store its answer afterwards, and a read
 *   that begins after it never joins the older request.
 * - Answers belong to one signed-in person in one organization. A different
 *   scope never sees them, in memory or in session storage, and nothing is
 *   stored until a scope is set, so nothing is kept while signed out or on
 *   the server.
 * - Failures are never cached.
 *
 * Adding a cached read, in `console-api.ts`:
 *
 * 1. Wrap the fetcher in `readQuery(["resource", ...narrowing], load, options)`
 *    and persist it only if a reload should paint from it.
 * 2. List the write paths that can change it in `MUTATION_INVALIDATIONS`, or
 *    confirm its resource is already covered. A cached read whose writes are
 *    not listed there keeps painting what it read before them.
 * 3. Start the page's state from `peekQuery(key)` and keep the read in its
 *    mount effect. Never skip the read because a value was found.
 */

export type QueryKeyPart = string | number | boolean | null | undefined;
/** The resource first, then whatever narrows it: `["chats", "mine", ""]`. */
export type QueryKey = readonly [resource: string, ...parts: QueryKeyPart[]];

export interface ReadQueryOptions {
  /** Mirror the value into session storage so a reload paints from it. */
  persist?: boolean;
  /** Cache the settled answer. Set false for transient reads. Defaults to true. */
  retain?: boolean;
  /** Join an identical read already in flight, and let later reads join this one. Defaults to true. */
  share?: boolean;
  /**
   * Start a new request even while one is in flight, and make it the one
   * later reads join: the state of the world changed since the older read
   * was sent, so its answer is no longer good enough for anyone.
   */
  fresh?: boolean;
}

const STORAGE_PREFIX = "puffle.query.v1:";
/** A value larger than this stays in memory only; session storage is shared with drafts. */
const PERSIST_LIMIT_BYTES = 256 * 1024;
/** A prefetch answers the one read it was made for, if that read comes within this long. */
const PREFETCH_WINDOW_MS = 15_000;

interface Entry {
  value: unknown;
  at: number;
}

interface Pending {
  promise: Promise<unknown>;
  fence: string;
}

let scope: string | null = null;
const entries = new Map<string, Entry>();
const inflight = new Map<string, Pending>();
/** Keys a prefetch was started for, and when, each waiting for the one read it answers. */
const prefetched = new Map<string, number>();
const generations = new Map<string, number>();
/** Per-key revisions fence reads superseded by an explicit fresh read. */
const readRevisions = new Map<string, number>();
let epoch = 0;

const browser = typeof window !== "undefined";

function storage(): Storage | null {
  if (!browser) return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function serialize(key: QueryKey): string {
  return JSON.stringify(key);
}

/** Whether a serialized key names `resource`, alone or narrowed by further parts. */
function belongsTo(serialized: string, resource: string): boolean {
  const head = JSON.stringify([resource]);
  return serialized === head || serialized.startsWith(`${head.slice(0, -1)},`);
}

/** Changes whenever `resource` is invalidated or the whole store is reset. */
function fence(resource: string): string {
  return `${epoch}:${generations.get(resource) ?? 0}`;
}

function storageKey(serialized: string): string {
  return `${STORAGE_PREFIX}${scope}|${serialized}`;
}

function storedKeys(store: Storage, keep: (key: string) => boolean): string[] {
  const matched: string[] = [];
  for (let index = 0; index < store.length; index += 1) {
    const key = store.key(index);
    if (key !== null && key.startsWith(STORAGE_PREFIX) && keep(key)) matched.push(key);
  }
  return matched;
}

function readStored(serialized: string): Entry | undefined {
  const store = storage();
  if (store === null) return undefined;
  try {
    const raw = store.getItem(storageKey(serialized));
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as Partial<Entry>;
    if (typeof parsed.at !== "number" || !("value" in parsed)) return undefined;
    return { value: parsed.value, at: parsed.at };
  } catch {
    return undefined;
  }
}

function peekEntry(serialized: string): Entry | undefined {
  if (scope === null) return undefined;
  const held = entries.get(serialized);
  if (held !== undefined) return held;
  const stored = readStored(serialized);
  if (stored !== undefined) entries.set(serialized, stored);
  return stored;
}

function store(serialized: string, value: unknown, persist: boolean, at: number = Date.now()): void {
  if (scope === null) return;
  const entry: Entry = { value, at };
  entries.set(serialized, entry);
  const target = storage();
  if (target === null) return;
  try {
    if (!persist) {
      target.removeItem(storageKey(serialized));
      return;
    }
    const raw = JSON.stringify(entry);
    if (raw.length > PERSIST_LIMIT_BYTES) {
      target.removeItem(storageKey(serialized));
      return;
    }
    target.setItem(storageKey(serialized), raw);
  } catch {
    // A full or unavailable session storage only costs the next reload its head start.
  }
}

function isPersisted(serialized: string): boolean {
  const target = storage();
  if (target === null) return false;
  try {
    return target.getItem(storageKey(serialized)) !== null;
  } catch {
    return false;
  }
}

/** The scope for one person in one organization, or null while either is unknown. */
export function queryCacheScopeFor(orgId: string | null, userId: string | null): string | null {
  return orgId && userId ? `${orgId}:${userId}` : null;
}

/** Reads that answer differently for a manager and a member: invoices, and the org's pending invitations. */
const ROLE_SCOPED_RESOURCES = ["billing", "organization"] as const;

/**
 * Records the person's role in the bound scope and forgets the role-scoped
 * answers unless they were stored under this same role, including across a
 * reload. Answers with no role on record count as another role's. An unknown
 * role, which Clerk reports while it loads the memberships, changes nothing.
 */
export function bindQueryCacheRole(role: string | null): void {
  if (!browser || scope === null || role === null) return;
  if (peekQuery<string>(["cache-role"]) === role) return;
  invalidateQueries(...ROLE_SCOPED_RESOURCES);
  writeQuery(["cache-role"], role, { persist: true });
}

/**
 * Binds the store to one signed-in person in one organization, or to nobody
 * with `null`, which makes it inert. Binding a scope purges what session
 * storage kept for any other scope, so a different sign-in in the same tab
 * starts from nothing; a null scope purges nothing, because the signed-in
 * person may be back in a moment and nothing can be read without their scope.
 */
export function setQueryCacheScope(next: string | null): void {
  if (!browser || next === scope) return;
  scope = next;
  epoch += 1;
  entries.clear();
  inflight.clear();
  prefetched.clear();
  readRevisions.clear();
  const target = storage();
  if (next === null || target === null) return;
  try {
    const own = `${STORAGE_PREFIX}${next}|`;
    for (const key of storedKeys(target, (candidate) => !candidate.startsWith(own))) target.removeItem(key);
  } catch {
    // Nothing of another scope can be read back without its scope being set.
  }
}

/** Who the store is bound to now, so work started for one scope can tell it has changed. */
export function queryCacheScope(): string | null {
  return scope;
}

/** The last answer this read returned, for the first paint. Never a reason to skip the read. */
export function peekQuery<T>(key: QueryKey): T | undefined {
  return peekEntry(serialize(key))?.value as T | undefined;
}

/** How long ago the held answer for this read was stored, or undefined when none is held. */
export function queryAgeMs(key: QueryKey, now: number = Date.now()): number | undefined {
  const entry = peekEntry(serialize(key));
  return entry === undefined ? undefined : now - entry.at;
}

/** Loads `key` through `load`, remembering the answer for the next paint. */
export async function readQuery<T>(key: QueryKey, load: () => Promise<T>, options: ReadQueryOptions = {}): Promise<T> {
  const serialized = serialize(key);
  const resource = key[0];
  const started = fence(resource);
  if (options.fresh === true) {
    readRevisions.set(serialized, (readRevisions.get(serialized) ?? 0) + 1);
    prefetched.delete(serialized);
    inflight.delete(serialized);
  }
  // A read with its own deadline neither joins a request nor consumes its
  // prefetch. A fresh read instead supersedes both above.
  if (options.share !== false && options.fresh !== true) {
    // A prefetch made for this read answers it once: the request if it is
    // still out, its answer if that landed, neither if anything changed since.
    const promised = prefetched.get(serialized);
    if (promised !== undefined) {
      prefetched.delete(serialized);
      if (Date.now() - promised <= PREFETCH_WINDOW_MS) {
        const pending = inflight.get(serialized);
        if (pending !== undefined && pending.fence === started) return pending.promise as Promise<T>;
        const cached = peekEntry(serialized);
        if (cached !== undefined && cached.at >= promised) return cached.value as T;
      }
    }
    const pending = inflight.get(serialized);
    if (pending !== undefined && pending.fence === started) return pending.promise as Promise<T>;
  }
  return startRead(serialized, resource, started, load, options);
}

function startRead<T>(
  serialized: string,
  resource: string,
  started: string,
  load: () => Promise<T>,
  options: ReadQueryOptions
): Promise<T> {
  const revision = readRevisions.get(serialized) ?? 0;
  const promise: Promise<T> = load()
    .then((value) => {
      if (options.retain !== false && fence(resource) === started && (readRevisions.get(serialized) ?? 0) === revision) {
        store(serialized, value, options.persist === true);
      }
      return value;
    })
    .finally(() => {
      if (inflight.get(serialized)?.promise === promise) inflight.delete(serialized);
    });
  if (options.share !== false) inflight.set(serialized, { promise, fence: started });
  return promise;
}

/**
 * Starts a read early, for the one read a page is about to make: that read
 * joins this request, or takes its answer if it already landed, as long as it
 * comes within `PREFETCH_WINDOW_MS` and nothing invalidated the resource in
 * between. The answer is kept like any read's. A failure is dropped here and
 * the page's own read loads as it would have.
 */
export function prefetchQuery<T>(key: QueryKey, load: () => Promise<T>, options: ReadQueryOptions = {}): Promise<void> {
  const serialized = serialize(key);
  const resource = key[0];
  const started = fence(resource);
  const pending = inflight.get(serialized);
  const promise = pending !== undefined && pending.fence === started
    ? pending.promise
    : startRead(serialized, resource, started, load, { ...options, share: true });
  prefetched.set(serialized, Date.now());
  return promise.then(() => undefined, () => undefined);
}

/** Changes whenever the store is reset or bound to another scope. */
export function queryCacheEpoch(): number {
  return epoch;
}

export interface WriteQueryOptions extends Pick<ReadQueryOptions, "persist"> {
  /**
   * The `queryCacheEpoch()` the write began under. A reply that lands after
   * the store moved to another sign-in belongs to the old one and is dropped.
   */
  epoch?: number;
  /**
   * When the oldest part of `value` was read, for a write that patches one
   * field into an earlier answer: the rest keeps its true age.
   */
  storedAt?: number;
}

/** Remembers an answer a write returned, so the next paint already shows it. */
export function writeQuery<T>(key: QueryKey, value: T, options: WriteQueryOptions = {}): void {
  if (options.epoch !== undefined && options.epoch !== epoch) return;
  store(serialize(key), value, options.persist === true, options.storedAt);
}

/** Patches a held answer in place; a key nothing is held for is left alone. */
export function updateQuery<T>(key: QueryKey, update: (current: T) => T): void {
  const serialized = serialize(key);
  const current = peekEntry(serialized);
  if (current === undefined) return;
  store(serialized, update(current.value as T), isPersisted(serialized));
}

/**
 * Forgets every answer held for these resources, however narrowed, and
 * fences the reads of them still in flight so they cannot store what they
 * were told before the change.
 */
export function invalidateQueries(...resources: readonly string[]): void {
  if (resources.length === 0) return;
  for (const resource of resources) generations.set(resource, (generations.get(resource) ?? 0) + 1);
  for (const serialized of entries.keys()) {
    if (resources.some((resource) => belongsTo(serialized, resource))) entries.delete(serialized);
  }
  for (const serialized of prefetched.keys()) {
    if (resources.some((resource) => belongsTo(serialized, resource))) prefetched.delete(serialized);
  }
  const target = storage();
  if (scope === null || target === null) return;
  try {
    const own = `${STORAGE_PREFIX}${scope}|`;
    for (const key of storedKeys(target, (candidate) =>
      candidate.startsWith(own) && resources.some((resource) => belongsTo(candidate.slice(own.length), resource))
    )) {
      target.removeItem(key);
    }
  } catch {
    // A stored entry that outlives its invalidation is still re-read on the next mount.
  }
}

/** Forgets everything, for every scope. */
export function clearQueryCache(): void {
  const current = scope;
  setQueryCacheScope(null);
  setQueryCacheScope(current);
  const target = storage();
  if (target === null) return;
  try {
    for (const key of storedKeys(target, () => true)) target.removeItem(key);
  } catch {
    // See invalidateQueries.
  }
}
