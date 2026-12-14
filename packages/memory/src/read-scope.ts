import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Memoizes identical point reads for the duration of one invocation: an eve
 * harness step, a console route, or any caller that opens `withReadScope`.
 *
 * Scoped reads are the correct cache lifetime here, not a TTL: a tenant
 * suspended mid-turn is still refused on the very next turn, but the dozen
 * serial reads a single turn makes against a remote control plane collapse to
 * one round trip each. Any write clears the scope, so a read-modify-write in
 * the same invocation never replays pre-write state.
 */

export type ReadScope = Map<string, Promise<unknown>>;

const fallbackScope = new AsyncLocalStorage<ReadScope>();

/**
 * eve keeps one ALS per process under a global symbol so separate bundle
 * instances share it. Each harness step runs inside `contextStorage.run` with
 * a fresh container, and its virtual values are never serialized across steps:
 * a value stored there lives exactly as long as the step does.
 */
interface EveContextContainer {
  get(key: { name: string }): unknown;
  setVirtualContext(key: { name: string }, value: unknown): void;
}

const EVE_CONTEXT_STORAGE = Symbol.for("eve.context-storage");
const SCOPE_KEY = { name: "puffle.read-scope" };

function eveScopeStore(): ReadScope | undefined {
  try {
    const storage = (globalThis as Record<symbol, unknown>)[EVE_CONTEXT_STORAGE] as
      | AsyncLocalStorage<EveContextContainer>
      | undefined;
    const container = storage?.getStore?.();
    if (
      container === undefined ||
      typeof container.get !== "function" ||
      typeof container.setVirtualContext !== "function"
    ) {
      return undefined;
    }
    const existing = container.get(SCOPE_KEY);
    if (existing instanceof Map) return existing as ReadScope;
    const created: ReadScope = new Map();
    container.setVirtualContext(SCOPE_KEY, created);
    return created;
  } catch {
    return undefined;
  }
}

/** The active scope, from an enclosing `withReadScope` or the live eve step. */
export function readScope(): ReadScope | undefined {
  return fallbackScope.getStore() ?? eveScopeStore();
}

/**
 * eve clears a container's virtual values at the start of every step, so a
 * scope held there dies with the step: each `turn.started`, recall and
 * `step.started` handler gets its own and the reads they share are queried
 * once per step. One turn's handlers are still one invocation, so the turn's
 * scope lives here instead, keyed by the durable `sessionId:turnId` identity
 * every turn callback carries. Entries expire so a process keeps no stale
 * scopes after the turn ends; a bounded map bounds the worst case.
 */
const TURN_SCOPE_TTL_MS = 30 * 60_000;
const TURN_SCOPE_MAX = 500;
const turnScopes = new Map<string, { scope: ReadScope; expires: number }>();

/** The read scope shared by every handler of the turn `key` names. */
export function turnReadScope(key: string): ReadScope {
  const now = Date.now();
  for (const [entryKey, entry] of turnScopes) {
    if (entry.expires <= now) turnScopes.delete(entryKey);
  }
  let entry = turnScopes.get(key);
  if (entry === undefined) {
    if (turnScopes.size >= TURN_SCOPE_MAX) {
      const oldest = turnScopes.keys().next().value;
      if (oldest !== undefined) turnScopes.delete(oldest);
    }
    entry = { scope: new Map(), expires: now + TURN_SCOPE_TTL_MS };
    turnScopes.set(key, entry);
  }
  return entry.scope;
}

/**
 * Runs `work` inside a read scope when none is active. Calls nested inside an
 * eve-managed step share the step's scope instead of opening another. An
 * explicit `scope` always applies: a caller that knows a wider identity (the
 * turn) binds it so nested reads dedupe across every step of that invocation.
 */
export async function withReadScope<T>(work: () => Promise<T>, scope?: ReadScope): Promise<T> {
  if (scope !== undefined) return fallbackScope.run(scope, work);
  if (readScope() !== undefined) return work();
  return fallbackScope.run(new Map(), work);
}

/**
 * Which database a memoized read came from. A write only invalidates reads of
 * the database it changed: a tenant-database write cannot change a
 * control-plane row, so the turn's tenant writes no longer drop its memoized
 * tenant, owner and billing reads. An untagged read is dropped by any write.
 */
export type ReadSource = "tenant" | "control";
const READ_SOURCES: readonly ReadSource[] = ["tenant", "control"];

/**
 * A write bumps its source's epoch rather than clearing every retained scope
 * eagerly: the next `scopedRead` on each scope drops the affected entries, so
 * a write never walks the retention map and a scope that is never read again
 * costs nothing.
 */
const writeEpochs: Record<ReadSource, number> = { tenant: 0, control: 0 };
const clearedAtEpoch = new WeakMap<ReadScope, Record<ReadSource, number>>();
const cachedAt = new WeakMap<Promise<unknown>, number>();
const cachedFrom = new WeakMap<Promise<unknown>, ReadSource>();

/**
 * A read can also name the tables it reads. Such an entry survives writes to
 * every other table of its database, which matters for reads a tool call
 * repeats while the same call writes its run ledger, chat status and receipts.
 * Statement text is matched against the registered table names, so only a
 * write that names one of them, or a write whose text is unknown, drops it.
 */
const tableEpochs = new Map<string, number>();
let everythingEpoch = 0;
const cachedTables = new WeakMap<Promise<unknown>, { readonly epochs: ReadonlyMap<string, number>; readonly everything: number }>();

function tableKey(source: ReadSource, table: string): string {
  return `${source}:${table.toLowerCase()}`;
}

function tableEntryCurrent(entry: Promise<unknown>): boolean {
  const recorded = cachedTables.get(entry);
  if (recorded === undefined) return true;
  if (recorded.everything !== everythingEpoch) return false;
  for (const [key, epoch] of recorded.epochs) if ((tableEpochs.get(key) ?? 0) !== epoch) return false;
  return true;
}

function dropWrittenEntries(store: ReadScope): void {
  const seen = clearedAtEpoch.get(store);
  const stale = READ_SOURCES.filter(source => seen?.[source] !== writeEpochs[source]);
  if (stale.length === 0) return;
  for (const [key, entry] of store) {
    if (cachedTables.has(entry)) continue;
    const source = cachedFrom.get(entry);
    if (source === undefined || stale.includes(source)) store.delete(key);
  }
  clearedAtEpoch.set(store, { ...writeEpochs });
}

/**
 * Returns the in-flight result for `key` in the active scope, or runs `read`
 * and remembers its promise. Without a scope this is a plain call.
 * Rejected reads are evicted so a later explicit retry makes a new read.
 *
 * `freshMs` bounds how long the entry may serve inside a long-lived scope
 * (one turn can outlive a request): a status-gated read such as the tenant
 * row re-runs once the entry is older than that, so a mid-turn suspension is
 * observed in bounded time instead of waiting for the turn to end.
 *
 * `source` names the database the read queries, so only a write to that
 * database drops it. `tables`, with a source, narrows that to writes naming
 * one of those tables.
 */
export function scopedRead<T>(
  key: string,
  read: () => Promise<T>,
  options?: { freshMs?: number; source?: ReadSource; tables?: readonly string[] }
): Promise<T> {
  const store = readScope();
  if (store === undefined) return read();
  dropWrittenEntries(store);
  const existing = store.get(key);
  if (existing !== undefined) {
    const at = cachedAt.get(existing);
    if (tableEntryCurrent(existing)
      && (options?.freshMs === undefined || (at !== undefined && Date.now() - at <= options.freshMs))) {
      return existing as Promise<T>;
    }
    store.delete(key);
  }
  const pending: Promise<T> = read().catch((cause: unknown) => {
    if (store.get(key) === pending) store.delete(key);
    throw cause;
  });
  cachedAt.set(pending, Date.now());
  if (options?.source !== undefined) {
    cachedFrom.set(pending, options.source);
    if (options.tables !== undefined && options.tables.length > 0) {
      const source = options.source;
      const epochs = new Map(options.tables.map(table => {
        const key = tableKey(source, table);
        if (!tableEpochs.has(key)) tableEpochs.set(key, 0);
        return [key, tableEpochs.get(key)!] as const;
      }));
      cachedTables.set(pending, { epochs, everything: everythingEpoch });
    }
  }
  store.set(key, pending);
  return pending;
}

/**
 * Called after any write in the same invocation: the next `scopedRead` on
 * every retained scope re-reads instead of replaying pre-write state, whether
 * that scope belongs to this turn or a concurrent one. A write names its
 * database so reads of the other one survive; without a source every read is
 * dropped.
 */
export function clearReadScope(source?: ReadSource, statement?: string): void {
  for (const each of source === undefined ? READ_SOURCES : [source]) writeEpochs[each] += 1;
  if (source === undefined) {
    everythingEpoch += 1;
    return;
  }
  const text = statement?.toLowerCase();
  const prefix = `${source}:`;
  for (const [key, epoch] of tableEpochs) {
    if (!key.startsWith(prefix)) continue;
    if (text === undefined || text.includes(key.slice(prefix.length))) tableEpochs.set(key, epoch + 1);
  }
}
